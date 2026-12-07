import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { CodexHookBridge } from "../core/codex-hook-bridge.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { withCodexCommandResult } from "../core/interfaces/codex-hook-command-result.ts";
import { codexHostTraceCapabilities, isHostTraceToolEvent } from "../core/interfaces/codex-host-trace-capture.ts";
import { codexProjectScope } from "../core/interfaces/codex-hook-bridge.ts";
import { CraftService } from "../core/service.ts";
import { McpServer } from "../core/mcp.ts";
import { LocalSupervisor } from "../core/supervisor.ts";
import { listDueStopIntents, withStopIntent } from "../core/interfaces/codex-tool-trace-retry.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-codex-recovery-"));
  const previousHookMode = process.env.CRAFT_HOOK_MODE;
  process.env.CRAFT_HOOK_MODE = "1";
  const projectRoot = join(root, "project");
  const codexHome = join(root, "codex-home");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(join(codexHome, "sessions"), { recursive: true });
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const service = await CraftService.open(store);
  const supervisor = new LocalSupervisor(service, store.paths);
  await supervisor.start();
  const bridge = new CodexHookBridge(service);
  const mcp = new McpServer(service, "component-experience-daily");
  const call = async (name: string, args: JsonObject = {}) => {
    const response = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return response?.result as JsonObject;
  };
  return {
    root, projectRoot, codexHome, store, service, bridge, mcp, call,
    async close() {
      await supervisor.close();
      store.close();
      if (previousHookMode === undefined) delete process.env.CRAFT_HOOK_MODE;
      else process.env.CRAFT_HOOK_MODE = previousHookMode;
      await rm(root, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function markStopOwnerExited(f: Fixture, scopeId: string): void {
  const partition = createHash("sha256").update(scopeId.slice("project:".length)).digest("hex");
  const path = join(f.store.paths.root, "project", partition, "trace", "tool-retry", "queue.db");
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE stop_intent SET host_pid=0,recover_after=0"); } finally { db.close(); }
}

test("a Stop interrupted before closing its journal leaves a content-free recovery intent", async t => {
  const f = await fixture();
  try {
    const session = "stop-intent-session", turn = "stop-intent-turn";
    await startTurn(f, session, turn);
    await failedCheck(f, session, turn);
    t.mock.method(f.bridge.journal, "close", async () => { throw new Error("simulated process interruption"); });
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "Stop" });
    const scope = codexProjectScope(f.projectRoot)!;
    const id = f.bridge.traceCapture.queueStopIntent({ ...base(f, session, turn), hook_event_name: "Stop" }, scope)!;
    const snapshot = withStopIntent(f.store.paths.root, scope.id, id, event => ({ action: "keep", status: "waiting", event }));
    assert.equal(snapshot.status, "waiting");
    assert.ok(!JSON.stringify(snapshot).includes("private command output"));
    assert.equal(f.store.list("experience_terminal_trace_retry", 100).length, 0);
    markStopOwnerExited(f, scope.id);
    assert.equal(f.bridge.traceCapture.cleanupNoToolStopIntent(id, scope.id).status, "reopened");
    const resumed = f.bridge.traceCapture.consumeTerminalRetry(id, scope.id);
    assert.equal(resumed.status, "completed");
    assert.notEqual((resumed.terminal as JsonObject).status, "verified");
    assert.equal(f.bridge.traceCapture.consumeTerminalRetry(id, scope.id).idempotent, true);
  } finally { await f.close(); }
});

test("a late verified Stop can upgrade an interrupted unverified recovery", async t => {
  const f = await fixture();
  try {
    const session = "slow-stop-session", turn = "slow-stop-turn";
    await startTurn(f, session, turn);
    await failedCheck(f, session, turn);
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "slow-stop-edit", tool_input: { file_path: "src/recovery.ts" }, tool_response: { success: true } });
    await passedCheck(f, session, turn);
    const scope = codexProjectScope(f.projectRoot)!;
    const id = f.bridge.traceCapture.queueStopIntent({ ...base(f, session, turn), hook_event_name: "Stop" }, scope)!;
    markStopOwnerExited(f, scope.id);
    assert.equal(f.bridge.traceCapture.cleanupNoToolStopIntent(id, scope.id).status, "reopened");
    assert.equal(f.bridge.traceCapture.consumeTerminalRetry(id, scope.id).terminal_status, "unverified");
    const stopped = await finish(f, session, turn);
    assert.equal((stopped.trace_capture as JsonObject)?.status, "verified");
    const { claimBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
    const ticketId = String((stopped.automatic_candidate as JsonObject).ticket_id);
    const claimed = claimBackgroundRecovery(f.service, f.store, scope.id, ticketId);
    assert.ok(Array.isArray(claimed.sources));
  } finally { await f.close(); }
});

test("Host event recognition requires a supported native PostToolUse tool", () => {
  assert.equal(isHostTraceToolEvent({
    session_host: "codex", hook_event_name: "PostToolUse", tool_name: "Bash",
  }), true);
  assert.equal(isHostTraceToolEvent({
    session_host: "codex", hook_event_name: "PostToolUse", tool_name: "mcp__browser__navigate",
  }), true);
  assert.equal(isHostTraceToolEvent({
    session_host: "claude", hook_event_name: "PostToolUse", tool_name: "Bash",
  }), true);
  assert.equal(isHostTraceToolEvent({
    session_host: "claude", hook_event_name: "PostToolUse", tool_name: "mcp__browser__navigate",
  }), true);
  assert.equal(isHostTraceToolEvent({
    session_host: "orca", hook_event_name: "PostToolUse", tool_name: "Bash",
  }), false);
  assert.equal(isHostTraceToolEvent({
    session_host: "codex", hook_event_name: "Stop", tool_name: "Bash",
  }), false);
  assert.equal(isHostTraceToolEvent({
    session_host: "codex", hook_event_name: "PostToolUse", tool_name: "Browser",
  }), false);
  assert.equal(isHostTraceToolEvent({
    session_host: "codex", hook_event_name: "PostToolUse", tool_name: "mcp__browser__navigate page",
  }), false);
  assert.equal(isHostTraceToolEvent({
    session_host: "codex", hook_event_name: "PostToolUse", tool_name: undefined,
  }), false);
});

function base(f: Fixture, session_id: string, turn_id: string) {
  return { session_host: "codex", cwd: f.projectRoot, session_id, turn_id };
}

async function commandEvent(f: Fixture, session_id: string, turn_id: string, tool_use_id: string, exitCode: number) {
  const command = "pnpm test";
  const transcriptPath = join(f.codexHome, "sessions", `session-${session_id}.jsonl`);
  const completion = { type: "event_msg", payload: { type: "item_completed", thread_id: session_id, turn_id,
    item: { type: "CommandExecution", id: tool_use_id, cwd: pathToFileURL(await realpath(f.projectRoot)).href,
      command: ["/bin/zsh", "-lc", command], status: exitCode === 0 ? "completed" : "failed", exit_code: exitCode } } };
  await writeFile(transcriptPath, `${JSON.stringify(completion)}\n`);
  return withCodexCommandResult({ ...base(f, session_id, turn_id), hook_event_name: "PostToolUse", tool_name: "Bash",
    tool_use_id, tool_input: { command }, tool_response: "private command output {{SECRET_result1234}}",
    transcript_path: transcriptPath }, f.codexHome);
}

async function startTurn(f: Fixture, session_id: string, turn_id: string) {
  await f.bridge.handle("experience", { ...base(f, session_id, turn_id), hook_event_name: "UserPromptSubmit",
    prompt: "Please update the project and verify it." });
  const output = await f.bridge.handle("context", { ...base(f, session_id, turn_id), hook_event_name: "UserPromptSubmit",
    prompt: "Please update the project and verify it." });
  return JSON.parse(String(output.additionalContext)) as { project_binding: string; scope: JsonObject };
}

async function failedCheck(f: Fixture, session_id: string, turn_id: string, callId = "failed-check") {
  return f.bridge.handle("experience", await commandEvent(f, session_id, turn_id, callId, 1));
}

async function passedCheck(f: Fixture, session_id: string, turn_id: string, callId = "passed-check") {
  return f.bridge.handle("experience", await commandEvent(f, session_id, turn_id, callId, 0));
}

async function finish(f: Fixture, session_id: string, turn_id: string): Promise<JsonObject> {
  return f.bridge.handle("experience", { ...base(f, session_id, turn_id), hook_event_name: "Stop" });
}

async function verifiedRecovery(f: Fixture, session_id: string, turn_id: string, legacy = true) {
  const binding = await startTurn(f, session_id, turn_id);
  await failedCheck(f, session_id, turn_id);
  await f.bridge.handle("experience", { ...base(f, session_id, turn_id), hook_event_name: "PostToolUse",
    tool_name: "Edit", tool_use_id: `recovery-edit-${turn_id}`, tool_input: { file_path: "src/recovery.ts" },
    tool_response: { success: true } });
  await passedCheck(f, session_id, turn_id);
  const stopped = await finish(f, session_id, turn_id);
  const ticket_id = String((stopped.automatic_candidate as JsonObject).ticket_id);
  if (legacy) { const ticket = f.store.get("experience_trace_distillation_ticket", ticket_id);
    f.store.save("experience_trace_distillation_ticket", ticket_id, { ...ticket, status: "pending_continuation", expires_at_ms: Date.now() + 900_000 }); }
  return { binding, stopped, ticket_id };
}

test("undeclared recovery_of_event_ref is ignored while a verified same-verifier recovery creates only a ticket", async () => {
  const f = await fixture();
  try {
    const capability = codexHostTraceCapabilities().find(item => item.tool_category === "recovery_linkage");
    assert.deepEqual(capability, {
      host: "codex", tool_category: "recovery_linkage", tools: [],
      status: "unsupported", reason_code: "native_post_tool_use_has_no_recovery_relation",
    });

    await startTurn(f, "forged-recovery-session", "forged-recovery-turn");
    const failed = await failedCheck(f, "forged-recovery-session", "forged-recovery-turn");
    const earlierEventRef = String((failed.trace_capture as JsonObject).event_ref);
    const recovery = await f.bridge.handle("experience", {
      ...base(f, "forged-recovery-session", "forged-recovery-turn"),
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_use_id: "forged-recovery-edit",
      tool_input: { file_path: "src/recovery.ts", new_string: "{{CUSTOMER_private1234}}" },
      tool_response: { success: true },
      // This key is not part of Codex's native PostToolUse schema.
      recovery_of_event_ref: earlierEventRef,
    });
    const recoveryCapture = recovery.trace_capture as JsonObject;
    assert.equal(recoveryCapture.status, "captured");
    assert.equal(recoveryCapture.recovery_relation_status, undefined);

    await passedCheck(f, "forged-recovery-session", "forged-recovery-turn");
    const stopped = await finish(f, "forged-recovery-session", "forged-recovery-turn");
    assert.equal(stopped.decision, undefined, JSON.stringify(stopped));
    assert.equal((stopped.automatic_candidate as JsonObject).status, "candidate_request");
    const ticketId = String((stopped.automatic_candidate as JsonObject).ticket_id);
    const ticket = f.store.get("experience_trace_distillation_ticket", ticketId);
    assert.equal(ticket.status, "background_pending");
    assert.equal(ticket.host, "codex");
    assert.equal(ticket.session_id, "forged-recovery-session");
    assert.equal(ticket.source_turn_id, "forged-recovery-turn");
    assert.equal(typeof ticket.authorization_digest, "string");
    assert.match(String(ticket.recovery_verifier_digest), /^sha256:[a-f0-9]{64}$/u);
    assert.equal((ticket.event_refs as JsonObject[]).length, 4);
    assert.equal(stopped.reason, undefined);
    assert.equal(f.store.count("experience_procedure"), 0);
    assert.equal(f.store.count("experience_learning_work_item"), 0);

    const trace = f.service.traceGet({ trace_id: String(recoveryCapture.trace_id) });
    const events = trace.events as JsonObject[];
    const edit = events.find(event => event.id === recoveryCapture.event_ref);
    assert.ok(edit);
    const refs = edit.input_refs as string[];
    assert.deepEqual(refs, [edit.id]);
    assert.ok(!refs.includes(earlierEventRef));
    assert.doesNotMatch(JSON.stringify(trace), /private command output|CUSTOMER_private1234|SECRET_result1234/u);
  } finally { await f.close(); }
});

test("completed or expired recovery tickets are never reoffered", async () => {
  const f = await fixture();
  try {
    const session = "expired-ticket", turn = "original-turn";
    const completed = await verifiedRecovery(f, session, turn);
    const ticket = f.store.get("experience_trace_distillation_ticket", completed.ticket_id);
    const terminal = completed.stopped.trace_capture as JsonObject;
    const input = { ...base(f, session, turn), hook_event_name: "Stop" };
    const scope = codexProjectScope(f.projectRoot)!;
    const duplicate = f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, scope, terminal);
    assert.equal(duplicate.idempotent, true);
    assert.equal(duplicate.ticket_id, completed.ticket_id);
    f.store.save("experience_trace_distillation_ticket", completed.ticket_id, { ...ticket, authorization_digest: "sha256:changed" });
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, scope, terminal).reason_code, "ticket_authorization_conflict");
    f.store.save("experience_trace_distillation_ticket", completed.ticket_id, { ...ticket, expires_at_ms: Date.now() - 1 });
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, scope, terminal).reason_code, "ticket_no_longer_pending");
    const expired = f.store.get("experience_trace_distillation_ticket", completed.ticket_id);
    f.store.save("experience_trace_distillation_ticket", completed.ticket_id, { ...expired, status: "submitted", expires_at_ms: Date.now() + 60_000 });
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, scope, terminal).reason_code, "ticket_no_longer_pending");
  } finally { await f.close(); }
});

test("automatic recovery ignores unsupported or unverified terminal identity", async () => {
  const f = await fixture();
  try {
    const scope = codexProjectScope(f.projectRoot)!;
    const input = { ...base(f, "session", "turn"), hook_event_name: "Stop" };
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate({ ...input, session_host: "orca" }, scope, null).reason_code, "unsupported_host_event");
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, null, null).reason_code, "terminal_verification_not_passed");
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate({ ...input, stop_hook_active: true }, scope, null).reason_code, "continuation_already_active");
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, scope, null).reason_code, "terminal_verification_not_passed");
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, scope, { status: "verified", outcome: "passed", trace_id: "wrong-trace" }).reason_code, "trace_identity_unavailable");
    assert.equal(f.store.list("experience_trace_distillation_ticket", 10).length, 0);
  } finally { await f.close(); }
});

test("Experience-owned recovery uses its own store when no continuation exists", async () => {
  const f = await fixture();
  try {
    Object.defineProperty(f.service, "capabilityOwned", { value: true, configurable: true });
    Object.defineProperty(f.service, "storageOwner", { value: "experience", configurable: true });
    const input = { ...base(f, "local-owner", "turn"), hook_event_name: "Stop" };
    assert.equal(f.bridge.traceCapture.captureAutomaticRecoveryCandidate(input, codexProjectScope(f.projectRoot)!, null).reason_code, "terminal_verification_not_passed");
  } finally { await f.close(); }
});

test("retryable recovery remains actionable when diagnostic recording fails", async t => {
  const f = await fixture();
  try {
    const session = "retryable-diagnostic", turn = "source-turn";
    await startTurn(f, session, turn);
    t.mock.method(f.bridge.traceCapture, "captureAutomaticRecoveryCandidate", () => ({ status: "retryable", ticket_id: "ticket-1" }));
    const append = f.store.appendEvent.bind(f.store);
    t.mock.method(f.store, "appendEvent", (stream: string, kind: string, payload: JsonObject) => {
      if (kind === "codex_hook.trace_distillation_ticket") throw new Error("diagnostic unavailable");
      return append(stream, kind, payload);
    });
    const stopped = await finish(f, session, turn);
    assert.equal(stopped.decision, undefined);
    assert.equal(stopped.reason, undefined);
    assert.equal((stopped.automatic_candidate as JsonObject).status, "retryable");
  } finally { t.mock.restoreAll(); await f.close(); }
});

test("owned Host Trace fails closed when Runtime or Experience owner is absent", async () => {
  const f = await fixture();
  try {
    const capture = f.bridge.traceCapture, scope = codexProjectScope(f.projectRoot)!;
    const input = { ...base(f, "missing-owner", "turn"), hook_event_name: "Stop" };
    Object.defineProperty(f.service, "capabilityOwned", { value: true, configurable: true });
    Object.defineProperty(f.service, "storageOwner", { value: "context", configurable: true });
    assert.throws(() => capture.recordTerminalVerification(input, scope, null), /Trace owner is unavailable/u);
    assert.throws(() => capture.captureAutomaticRecoveryCandidate(input, scope, null), /Experience ticket owner is unavailable/u);
    assert.equal(f.store.list("experience_trace_distillation_ticket", 10).length, 0);
  } finally { await f.close(); }
});

test("automatic recovery rejects drifted Trace, terminal Observation and missing Evidence", async () => {
  for (const mode of ["trace", "terminal", "observation", "evidence", "empty-evidence", "missing-evidence-list", "no-output", "missing-output", "wrong-order"] as const) {
    const f = await fixture();
    try {
      const session = `drift-${mode}`, turn = "source-turn";
      const completed = await verifiedRecovery(f, session, turn);
      f.store.remove("experience_trace_distillation_ticket", completed.ticket_id);
      const terminalCapture = completed.stopped.trace_capture as JsonObject;
      const traceId = String(terminalCapture.trace_id);
      const trace = f.store.get("trace", traceId);
      const events = f.store.list("trace_event", 100, event => event.trace_id === traceId);
      const terminal = events.find(event => event.event_kind === "task.terminal_verification")!;
      const observationId = String((terminal.output_refs as string[])[0]);
      const observation = f.store.get("workflow_evolution_observation", observationId);
      if (mode === "trace") f.store.save("trace", traceId, { ...trace, status: "failed" });
      if (mode === "terminal") f.store.save("trace_event", String(terminal.id), { ...terminal, status: "failed" });
      if (mode === "observation") f.store.save("workflow_evolution_observation", observationId, { ...observation, lifecycle: "rejected" });
      if (mode === "evidence") f.store.save("workflow_evolution_observation", observationId, { ...observation, evidence_ids: ["missing-evidence"] });
      if (mode === "empty-evidence") f.store.save("workflow_evolution_observation", observationId, { ...observation, evidence_ids: [] });
      if (mode === "missing-evidence-list") f.store.save("workflow_evolution_observation", observationId, { ...observation, evidence_ids: null });
      if (mode === "no-output") f.store.save("trace_event", String(terminal.id), { ...terminal, output_refs: [] });
      if (mode === "missing-output") f.store.save("trace_event", String(terminal.id), { ...terminal, output_refs: null });
      if (mode === "wrong-order") {
        const failed = events.find(event => event.event_kind === "host.tool.completed" && event.status === "failed")!;
        f.store.save("trace_event", String(failed.id), { ...failed, sequence: Number(terminal.sequence) + 1 });
      }
      const result = f.bridge.traceCapture.captureAutomaticRecoveryCandidate({ ...base(f, session, turn), hook_event_name: "Stop" }, codexProjectScope(f.projectRoot)!, terminalCapture);
      assert.equal(result.reason_code, mode === "trace" ? "trace_not_verified" : mode === "terminal" || mode === "wrong-order" ? "no_failed_verification_before_pass"
        : ["observation", "no-output", "missing-output", "evidence", "empty-evidence", "missing-evidence-list"].includes(mode) ? "verified_observation_unavailable" : "verified_evidence_unavailable");
      assert.equal(f.store.list("experience_trace_distillation_ticket", 10).length, 0);
    } finally { await f.close(); }
  }
});

test("verified recovery ticket preserves bounded MCP tool identity without raw payload", async () => {
  const f = await fixture();
  try {
    const session = "recovery-mcp", turn = "source-turn";
    await startTurn(f, session, turn);
    const failed = await failedCheck(f, session, turn);
    f.service.traceAppend({ trace_id: (failed.trace_capture as JsonObject).trace_id, event_id: "unavailable-terminal",
      event_kind: "task.terminal_verification.unavailable", actor: "host", source: "codex", trust: "observed",
      operation_id: "codex_task_terminal_verification", status: "unknown", data: {}, summary: "Terminal verification unavailable" });
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "PostToolUse", tool_name: "mcp__browser__navigate",
      tool_use_id: "mcp-recovery", tool_input: { url: "https://private.example/secret" }, tool_response: "private response" });
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "recovery-edit",
      tool_input: { file_path: "src/recovery.ts" }, tool_response: { success: true } });
    await passedCheck(f, session, turn);
    const stopped = await finish(f, session, turn);
    const ticketId = String((stopped.automatic_candidate as JsonObject).ticket_id);
    const ticket = f.store.get("experience_trace_distillation_ticket", ticketId);
    const api = (ticket.event_refs as JsonObject[]).find(event => event.tool_category === "api_mcp");
    assert.equal(api?.tool_name, "mcp__browser__navigate");
    assert((ticket.event_refs as JsonObject[]).some(event => event.event_kind === "task.terminal_verification.unavailable"));
    assert.equal(JSON.stringify(ticket).includes("private.example"), false);
    assert.equal(JSON.stringify(ticket).includes("private response"), false);
  } finally { await f.close(); }
});

test("ordinary successful Host work still stays Trace-only without verified recovery linkage", async () => {
  const f = await fixture();
  try {
    await startTurn(f, "ordinary-session", "ordinary-turn");
    await f.bridge.handle("experience", { ...base(f, "ordinary-session", "ordinary-turn"), hook_event_name: "PostToolUse",
      tool_name: "Edit", tool_use_id: "ordinary-edit", tool_input: { file_path: "src/ordinary.ts" },
      tool_response: { success: true } });
    await passedCheck(f, "ordinary-session", "ordinary-turn");
    const stopped = await finish(f, "ordinary-session", "ordinary-turn");
    assert.equal((stopped.automatic_candidate as JsonObject).reason_code, "no_failed_verification_before_pass");
    assert.equal(f.store.count("experience_procedure"), 0);
    assert.equal(f.store.count("experience_learning_work_item"), 0);
  } finally { await f.close(); }
});

test("MCP continuation consumes the exact same-session ticket once and links the Candidate to a Work Item", async () => {
  const f = await fixture();
  try {
    const { binding, stopped, ticket_id: ticketId } = await verifiedRecovery(f, "ticket-session", "ticket-turn");
    assert.equal(stopped.decision, undefined, JSON.stringify(stopped));
    const list = await f.mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const distillTool = ((list?.result as JsonObject).tools as JsonObject[]).find(tool => tool.name === "craft_experience_trace_distill");
    const schema = distillTool?.inputSchema as JsonObject;
    const properties = schema.properties as JsonObject;
    assert.equal((properties.ticket_id as JsonObject).type, "string");
    assert.deepEqual((properties.decision as JsonObject).enum, ["skip", "retry"]);

    const read = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId });
    assert.equal(read.isError, false, JSON.stringify(read));
    const readResult = read.structuredContent as JsonObject;
    assert.equal(readResult.status, "sources_ready");
    const source = (readResult.sources as JsonObject[])[0]!;
    assert.equal(source.session_id, "ticket-session");
    assert.equal(source.turn_id, "ticket-turn");
    const events = source.event_refs as JsonObject[];
    assert.equal(events.length, 4);
    assert.equal(events.filter(event => typeof event.verification_digest === "string").length, 2);
    const failed = events.find(event => event.status === "failed")!;
    const observedText = `Observed Host Trace fields: event_kind=${failed.event_kind}; operation_id=${failed.operation_id}; status=${failed.status}; sequence=${failed.sequence}.`;
    const candidate = {
      title: { text: "Review a verified project-check recovery", provenance: "inferred", source_refs: [] },
      applies_when: { text: observedText, provenance: "host_observed", source_refs: [failed.id] },
      exclude_when: { text: "The failure is unrelated to this project check", provenance: "inferred", source_refs: [] },
      steps: [{ text: "Investigate the failing check before changing the project", provenance: "inferred", source_refs: [] }],
      pitfalls: [],
      done_criteria: { text: "The bound verifier reports a passed result", provenance: "inferred", source_refs: [] },
      failure_handling: { text: "Keep the candidate unverified if the check does not pass", provenance: "inferred", source_refs: [] },
      focus: [], exclude_topics: [],
    };
    const submitted = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding,
      ticket_id: ticketId, candidate });
    assert.equal(submitted.isError, false, JSON.stringify(submitted));
    const result = submitted.structuredContent as JsonObject;
    assert.equal(result.status, "captured");
    assert.equal(result.learning_work_item_status, "blocked");
    assert.equal(result.blocked_reason, "evaluation_contract_unavailable");
    const ticket = f.store.get("experience_trace_distillation_ticket", ticketId);
    assert.equal(ticket.status, "submitted");
    assert.equal((ticket.candidate_ref as JsonObject).kind, "experience_procedure");
    assert.equal((ticket.work_item_ref as JsonObject).kind, "experience_learning_work_item");
    assert.equal(f.store.count("experience_learning_work_item"), 1);
    const retry = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId,
      candidate });
    assert.equal(retry.isError, false);
    assert.equal((retry.structuredContent as JsonObject).idempotent, true);
    assert.equal(f.store.count("experience_learning_work_item"), 1);
  } finally { await f.close(); }
});

test("MCP capture rolls back when the claimed ticket changes during owner capture", async t => {
  const f = await fixture();
  try {
    const { binding, ticket_id: ticketId } = await verifiedRecovery(f, "capture-race-session", "capture-race-turn");
    const read = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId });
    const source = ((read.structuredContent as JsonObject).sources as JsonObject[])[0]!;
    const failed = (source.event_refs as JsonObject[]).find(event => event.status === "failed")!;
    const observed = `Observed Host Trace fields: event_kind=${failed.event_kind}; operation_id=${failed.operation_id}; status=${failed.status}; sequence=${failed.sequence}.`;
    const candidate = {
      title: { text: "Review a verified project-check recovery", provenance: "inferred", source_refs: [] },
      applies_when: { text: observed, provenance: "host_observed", source_refs: [failed.id] },
      exclude_when: { text: "The failure is unrelated to this project check", provenance: "inferred", source_refs: [] },
      steps: [{ text: "Investigate the failing check before changing the project", provenance: "inferred", source_refs: [] }],
      pitfalls: [], done_criteria: { text: "The bound verifier reports a passed result", provenance: "inferred", source_refs: [] },
      failure_handling: { text: "Keep the candidate unverified if the check does not pass", provenance: "inferred", source_refs: [] },
      focus: [], exclude_topics: [],
    };
    const originalGet = f.store.get.bind(f.store);
    t.mock.method(f.store, "get", (kind: string, id: string) => {
      const row = originalGet(kind, id);
      return kind === "experience_trace_distillation_ticket" && id === ticketId ? { ...row, status: "retryable" } : row;
    });
    const result = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId, candidate });
    assert.equal((result.structuredContent as JsonObject).reason_code, "learning_work_item_unavailable", JSON.stringify(result));
    assert.equal(f.store.count("experience_procedure"), 0);
    assert.equal(f.store.count("experience_learning_work_item"), 0);
    assert.equal(originalGet("experience_trace_distillation_ticket", ticketId).status, "continuation_claimed");
  } finally { await f.close(); }
});

test("an explicit continuation skip closes the ticket without creating a Candidate or Work Item", async () => {
  const f = await fixture();
  try {
    const { binding, ticket_id: ticketId } = await verifiedRecovery(f, "skip-session", "skip-turn");
    const result = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding,
      ticket_id: ticketId, decision: "skip" });
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal((result.structuredContent as JsonObject).status, "skipped");
    assert.equal(f.store.get("experience_trace_distillation_ticket", ticketId).status, "skipped");
    assert.equal(f.store.count("experience_procedure"), 0);
    assert.equal(f.store.count("experience_learning_work_item"), 0);
    const replay = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding,
      ticket_id: ticketId, decision: "skip" });
    assert.equal(replay.isError, false);
    assert.equal((replay.structuredContent as JsonObject).status, "skipped");
    assert.equal((replay.structuredContent as JsonObject).idempotent, true);
  } finally { await f.close(); }
});

test("MCP continuation rejects missing, expired, prematurely retried and drifted tickets", async () => {
  const f = await fixture();
  try {
    const { binding, ticket_id: ticketId } = await verifiedRecovery(f, "ticket-boundary-session", "ticket-boundary-turn");
    const call = (extra: JsonObject) => f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ...extra });
    assert.match(JSON.stringify(await call({ ticket_id: "missing-ticket" })), /ticket is unavailable/u);
    assert.match(JSON.stringify(await call({ ticket_id: ticketId, decision: "retry" })), /ticket is unavailable/u);
    assert.match(JSON.stringify(await call({ ticket_id: ticketId, decision: "skip", candidate: {} })), /decision requires an eligible ticket_id/u);
    const initial = f.store.get("experience_trace_distillation_ticket", ticketId);
    f.store.save("experience_trace_distillation_ticket", ticketId, { ...initial, expires_at_ms: Date.now() - 1 });
    assert.match(JSON.stringify(await call({ ticket_id: ticketId })), /ticket is unavailable/u);
    let current = f.store.get("experience_trace_distillation_ticket", ticketId);
    f.store.save("experience_trace_distillation_ticket", ticketId, { ...current, expires_at_ms: initial.expires_at_ms, trace_record_digest: "sha256:changed" });
    assert.match(JSON.stringify(await call({ ticket_id: ticketId })), /Authorized Trace source is unavailable or changed/u);
    current = f.store.get("experience_trace_distillation_ticket", ticketId);
    f.store.save("experience_trace_distillation_ticket", ticketId, { ...current, trace_record_digest: initial.trace_record_digest,
      recovery_verifier_digest: `sha256:${"1".repeat(64)}` });
    assert.match(JSON.stringify(await call({ ticket_id: ticketId })), /ticket no longer proves a failed and then passed identical verifier/u);
    current = f.store.get("experience_trace_distillation_ticket", ticketId);
    f.store.save("experience_trace_distillation_ticket", ticketId, { ...current, recovery_verifier_digest: initial.recovery_verifier_digest,
      authorization_digest: "sha256:changed" });
    assert.match(JSON.stringify(await call({ ticket_id: ticketId })), /Authorized Trace source no longer matches its ticket/u);
    assert.equal(f.store.count("experience_procedure"), 0);
    assert.equal(f.store.count("experience_learning_work_item"), 0);
  } finally { await f.close(); }
});

test("MCP continuation rejects a ticket if its pinned Trace events or terminal event disappear", async t => {
  for (const mode of ["all", "terminal"] as const) {
    const f = await fixture();
    try {
      const { binding, ticket_id: ticketId } = await verifiedRecovery(f, `missing-${mode}-session`, `missing-${mode}-turn`);
      const originalList = f.store.list.bind(f.store);
      t.mock.method(f.store, "list", (kind: string, ...args: Parameters<typeof f.store.list> extends [string, ...infer Rest] ? Rest : never) => {
        const rows = originalList(kind, ...args);
        return kind === "trace_event" ? mode === "all" ? [] : rows.filter(row => row.event_kind !== "task.terminal_verification") : rows;
      });
      const response = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId });
      assert.match(JSON.stringify(response), /ticket no longer proves a failed and then passed identical verifier/u);
      assert.equal(f.store.count("experience_procedure"), 0);
      assert.equal(f.store.count("experience_learning_work_item"), 0);
    } finally { t.mock.restoreAll(); await f.close(); }
  }
});

test("MCP skip rejects a ticket whose claimed state changes before closing", async t => {
  const f = await fixture();
  try {
    const { binding, ticket_id: ticketId } = await verifiedRecovery(f, "skip-race-session", "skip-race-turn");
    const originalFind = f.store.find.bind(f.store);
    let ticketReads = 0;
    t.mock.method(f.store, "find", (kind: string, id: string, version?: number, hydrate?: boolean) => {
      const found = originalFind(kind, id, version, hydrate);
      if (kind === "experience_trace_distillation_ticket" && id === ticketId && ++ticketReads === 3 && found) return { ...found, status: "retryable" };
      return found;
    });
    const result = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId, decision: "skip" });
    assert.match(JSON.stringify(result), /ticket cannot be skipped from this Host turn/u);
    assert.equal(f.store.count("experience_procedure"), 0);
    assert.equal(f.store.count("experience_learning_work_item"), 0);
  } finally { t.mock.restoreAll(); await f.close(); }
});

test("a read-only or interrupted continuation becomes retryable and needs a newly bound retry", async () => {
  const f = await fixture();
  try {
    const { binding, ticket_id: ticketId } = await verifiedRecovery(f, "retry-session", "retry-source-turn");
    const read = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id: ticketId });
    assert.equal(read.isError, false);
    assert.equal(f.store.get("experience_trace_distillation_ticket", ticketId).status, "continuation_claimed");

    const wrongTurn = await startTurn(f, "retry-session", "retry-other-turn");
    const crossTurn = await f.call("craft_experience_trace_distill", { project_binding: wrongTurn.project_binding, ticket_id: ticketId });
    assert.equal(crossTurn.isError, true);

    const stopped = await f.bridge.handle("experience", { ...base(f, "retry-session", "retry-other-turn"),
      hook_event_name: "Stop", stop_hook_active: true });
    assert.equal((stopped.automatic_candidate as JsonObject).status, "retryable");
    assert.equal(f.store.get("experience_trace_distillation_ticket", ticketId).status, "retryable");

    const retried = await f.call("craft_experience_trace_distill", { project_binding: wrongTurn.project_binding,
      ticket_id: ticketId, decision: "retry" });
    assert.equal(retried.isError, false, JSON.stringify(retried));
    assert.equal((retried.structuredContent as JsonObject).status, "sources_ready");
    const ticket = f.store.get("experience_trace_distillation_ticket", ticketId);
    assert.equal(ticket.status, "continuation_claimed");
    assert.equal(ticket.continuation_turn_id, "retry-other-turn");
  } finally { await f.close(); }
});

test("background recovery keeps a non-blocking ticket, leases it safely and closes it once", async () => {
  const { claimBackgroundRecovery, completeBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "background-recovery", "source-turn", false);
    assert.equal(task.stopped.decision, undefined);
    assert.equal(task.stopped.reason, undefined);
    const scope = codexProjectScope(f.projectRoot)!;
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "background_pending");
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, "project:wrong", task.ticket_id, 1_000), /scope/u);
    const first = claimBackgroundRecovery(f.service, f.store, String(scope.id), task.ticket_id, 1_000);
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, String(scope.id), task.ticket_id, 1_001), /lease/u);
    const second = claimBackgroundRecovery(f.service, f.store, String(scope.id), task.ticket_id, 121_001);
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, String(scope.id), task.ticket_id, String(first.lease_token), "skip", undefined, 121_002), /lease/u);
    assert.equal(completeBackgroundRecovery(f.service, f.store, String(scope.id), task.ticket_id, String(second.lease_token), "skip", undefined, 121_002).status, "skipped");
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "skipped");
  } finally { await f.close(); }
});

test("expired recovery lease is repaired only with a valid owner record and leaves a content-free audit", async () => {
  const { claimBackgroundRecovery, completeBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "safe-repair", "source-turn", false);
    const scope = String(codexProjectScope(f.projectRoot)!.id);
    const initial = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 1_000);
    const claimed = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    f.store.save("experience_trace_distillation_ticket", task.ticket_id, { ...claimed, lease_expires_at_ms: null });
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 121_001), /lease unavailable/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).lease_expires_at_ms, null);
    f.store.save("experience_trace_distillation_ticket", task.ticket_id, claimed);
    const repaired = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 121_001);
    assert.equal(repaired.recovery_action, "expired_lease_reclaimed");
    const readBack = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    assert.equal(readBack.lease_token, repaired.lease_token);
    const audit = f.store.events("experience-safe-repair", 10);
    assert.equal(audit.length, 1);
    assert(!JSON.stringify(audit).includes(String(initial.lease_token)));
    assert(!JSON.stringify(audit).includes(String(repaired.lease_token)));
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(initial.lease_token), "skip", undefined, 121_002), /lease/u);
    assert.equal(completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(repaired.lease_token), "skip", undefined, 121_002).status, "skipped");
  } finally { await f.close(); }
});

test("a failed repair audit leaves the expired lease recoverable", async t => {
  const { claimBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "safe-repair-audit-failure", "source-turn", false);
    const scope = String(codexProjectScope(f.projectRoot)!.id);
    const original = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 1_000);
    const append = f.store.appendEvent.bind(f.store);
    const mock = t.mock.method(f.store, "appendEvent", ((stream: string, event: string, value: JsonObject) => {
      if (stream === "experience-safe-repair") throw new Error("audit unavailable");
      return append(stream, event, value);
    }) as typeof f.store.appendEvent);
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 121_001), /audit unavailable/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).lease_token, original.lease_token);
    mock.mock.restore();
    const repaired = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 121_002);
    assert.equal(repaired.recovery_action, "expired_lease_reclaimed");
  } finally { await f.close(); }
});

test("real Host recovery ticket is claimed and captured by background Worker", async () => {
  const { claimBackgroundRecovery, completeBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const { runRecoveryTicketOnce } = await import("../deploy/experience-learning/recovery-ticket-worker.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "worker-background-recovery", "source-turn", false);
    const scope = String(codexProjectScope(f.projectRoot)!.id);
    const policy = join(f.root, "rules.json");
    await writeFile(policy, JSON.stringify([{ name: "customer_marker", pattern: "RESTRICTED_CUSTOMER" }]));
    const section = (text: string) => ({ text, provenance: "inferred", source_refs: [] });
    const candidate = { title: section("复查失败的项目验证"), applies_when: section("项目验证先失败后通过"), exclude_when: section("验证不属于当前项目"),
      steps: [section("检查验证结果并复核修改")], pitfalls: [], done_criteria: section("验证结果可复查"),
      failure_handling: section("保留失败结果供后续检查"), focus: [], exclude_topics: [] };
    const client = { async call(name: string, args: JsonObject = {}): Promise<JsonObject> {
      if (name === "craft_experience_recovery_list_internal") return { tickets: [{ ticket_id: task.ticket_id, scope }] };
      if (name === "craft_evaluation_model_profile_ensure_single") return { status: "ready_for_adapter", profile: { id: "profile", version: 1, provider: "codex-cli", model: "test-model" } };
      if (name === "craft_evaluation_model_profile_get") return { readiness: { status: "ready_for_adapter" } };
      if (name === "craft_experience_recovery_claim_internal") return claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id);
      if (name === "craft_experience_recovery_complete_internal") return completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id,
        String(args.lease_token), args.decision as "candidate" | "skip", args.candidate);
      throw new Error("unexpected call");
    } };
    const provider = { provider: "codex-cli", label: "test", protocol: "openai-compatible" as const, host_managed_auth: true,
      base_url: "https://example.invalid/v1", api_key_env: "TEST_KEY", chat_path: "/chat/completions", models: { standard: "test-model" }, cost_hint: 0, supports_tools: false };
    const transport = { async complete() { return { text: JSON.stringify({ decision: "candidate", candidate }), model: "test-model", usage: { input_tokens: 1, output_tokens: 1 } }; } };
    assert.equal(task.stopped.decision, undefined);
    const result = await runRecoveryTicketOnce({ client, env: { CRAFT_DATASEC_RULES: policy }, providers: [provider], transport });
    assert.equal(result.status, "captured");
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    assert.equal(ticket.status, "submitted");
    assert.equal(f.store.get("experience_procedure", String((ticket.candidate_ref as JsonObject).id)).routeable, false);
  } finally { await f.close(); }
});

test("background recovery rejects changed source after concurrent claim and supports expired retry", async () => {
  const { claimBackgroundRecovery, completeBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "background-conflict", "source-turn", false);
    const scope = String(codexProjectScope(f.projectRoot)!.id);
    const results = await Promise.allSettled([0, 1].map(() => Promise.resolve().then(() => claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 1_000))));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(results.filter(result => result.status === "rejected").length, 1);
    const original = (results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<JsonObject>).value;
    const retried = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 121_001);
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(original.lease_token), "skip", undefined, 121_002), /lease/u);
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    const eventId = String((ticket.event_refs as JsonObject[])[0]!.id);
    const event = f.store.get("trace_event", eventId);
    f.store.save("trace_event", eventId, { ...event, status: "succeeded" });
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(retried.lease_token), "skip", undefined, 121_002), /source|changed|match|unavailable/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "background_claimed");
  } finally { await f.close(); }
});

test("background recovery rejects a newer Trace version even when its pinned version remains readable", async () => {
  const { claimBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "background-version-drift", "source-turn", false);
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    const traceId = String((ticket.trace_ref as JsonObject).id);
    const original = f.store.get("trace", traceId);
    f.store.save("trace", traceId, { ...original, status: "failed" });
    assert(f.store.find("trace", traceId, Number(original.version)));
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, String(codexProjectScope(f.projectRoot)!.id), task.ticket_id), /source changed/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "background_pending");
  } finally { await f.close(); }
});

test("background recovery rejects Trace version drift after claim without closing its ticket", async () => {
  const { claimBackgroundRecovery, completeBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "background-claim-drift", "source-turn", false);
    const scope = String(codexProjectScope(f.projectRoot)!.id);
    const claim = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id, 1_000);
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    const traceId = String((ticket.trace_ref as JsonObject).id);
    const trace = f.store.get("trace", traceId);
    f.store.save("trace", traceId, { ...trace, status: "failed" });
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(claim.lease_token), "skip", undefined, 1_001), /source changed/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "background_claimed");
  } finally { await f.close(); }
});

test("background recovery cannot claim an expired legacy continuation ticket", async () => {
  const { claimBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "background-expired-legacy", "source-turn");
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    f.store.save("experience_trace_distillation_ticket", task.ticket_id, { ...ticket, status: "retryable", expires_at_ms: 1000 });
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, String(codexProjectScope(f.projectRoot)!.id), task.ticket_id, 1001), /lease unavailable/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "retryable");
  } finally { await f.close(); }
});

test("background recovery rejects corrupt tickets and invalid completion without losing work", async () => {
  const { claimBackgroundRecovery, completeBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  try {
    const task = await verifiedRecovery(f, "background-invalid", "source-turn", false);
    const scope = String(codexProjectScope(f.projectRoot)!.id);
    const original = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    f.store.save("experience_trace_distillation_ticket", task.ticket_id, { ...original, recovery_verifier_digest: "bad" });
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id), /verifier digest/u);
    f.store.save("experience_trace_distillation_ticket", task.ticket_id, { ...original, authorization_digest: "bad" });
    assert.throws(() => claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id), /authorization changed/u);
    f.store.save("experience_trace_distillation_ticket", task.ticket_id, original);
    const claim = claimBackgroundRecovery(f.service, f.store, scope, task.ticket_id);
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(claim.lease_token), "candidate", undefined), /decision is invalid/u);
    assert.throws(() => completeBackgroundRecovery(f.service, f.store, scope, task.ticket_id, String(claim.lease_token), "candidate", { text: ["fixture", "example.invalid"].join("@") }), /sensitive/u);
    assert.equal(f.store.get("experience_trace_distillation_ticket", task.ticket_id).status, "background_claimed");
  } finally { await f.close(); }
});

test("background recovery protects its Trace from a concurrent writer while claiming", async t => {
  const { claimBackgroundRecovery } = await import("../core/application/use-cases/trace-distillation.ts");
  const f = await fixture();
  let other: CraftStore | undefined;
  try {
    const task = await verifiedRecovery(f, "background-concurrent-writer", "source-turn", false);
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    const traceId = String((ticket.trace_ref as JsonObject).id);
    const trace = f.store.get("trace", traceId);
    other = await new CraftStore(f.store.paths).open();
    const originalFind = f.store.find.bind(f.store);
    let attempted = false;
    t.mock.method(f.store, "find", ((kind: string, key: string, ...args: unknown[]) => {
      if (!attempted && kind === "trace" && key === traceId) {
        attempted = true;
        assert.throws(() => other!.save("trace", traceId, { ...trace, status: "failed" }), /locked|busy/u);
      }
      return originalFind(kind, key, ...(args as [number?, boolean?]));
    }) as typeof f.store.find);
    const claim = claimBackgroundRecovery(f.service, f.store, String(codexProjectScope(f.projectRoot)!.id), task.ticket_id);
    assert.equal(typeof claim.lease_token, "string");
    assert.equal(attempted, true);
    assert.equal(f.store.get("trace", traceId).version, trace.version);
  } finally { t.mock.restoreAll(); other?.close(); await f.close(); }
});

test("Stop retries terminal capture outside the Experience transaction when Trace appears after its first lookup", async t => {
  const f = await fixture();
  try {
    const session = "terminal-appears", turn = "source-turn";
    await startTurn(f, session, turn);
    await failedCheck(f, session, turn);
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "PostToolUse",
      tool_name: "Edit", tool_use_id: "appearing-edit", tool_input: { file_path: "src/example.ts" }, tool_response: { success: true } });
    const passed = await passedCheck(f, session, turn);
    const traceId = String((passed.trace_capture as JsonObject).trace_id);
    const originalFind = f.store.find.bind(f.store);
    let hidden = false;
    t.mock.method(f.store, "find", ((kind: string, key: string, ...args: unknown[]) => {
      if (!hidden && kind === "trace" && key === traceId) { hidden = true; return null; }
      return originalFind(kind, key, ...(args as [number?, boolean?]));
    }) as typeof f.store.find);
    const stopped = await finish(f, session, turn);
    assert.equal(hidden, true);
    assert.equal((stopped.trace_capture as JsonObject).status, "verified");
    assert.equal((stopped.automatic_candidate as JsonObject).status, "candidate_request");
    assert.equal(stopped.decision, undefined);
  } finally { t.mock.restoreAll(); await f.close(); }
});

test("late Trace receives persisted terminal recovery after Stop and retry is idempotent", async () => {
  const { CodexHostTraceCapture } = await import("../core/interfaces/codex-host-trace-capture.ts");
  const f = await fixture();
  try {
    const session = "late-terminal-session", turn = "late-terminal-turn";
    await startTurn(f, session, turn);
    await failedCheck(f, session, turn);
    await passedCheck(f, session, turn);
    const capture = new CodexHostTraceCapture(f.service), scope = codexProjectScope(f.projectRoot)!;
    const initialTrace = f.store.list("trace", 100, row => row.session_id === session)[0]!;
    const originalFind = f.store.find.bind(f.store);
    let withheld = 2;
    f.store.find = ((kind: string, id: string, ...rest: unknown[]) => {
      if (kind === "trace" && id === initialTrace.id && withheld > 0) { withheld--; return null; }
      return originalFind(kind, id, ...rest as []);
    }) as typeof f.store.find;
    try { assert.equal((await finish(f, session, turn)).decision, undefined); }
    finally { f.store.find = originalFind; }
    assert.equal(withheld, 0);
    const records = f.store.list("experience_terminal_trace_retry", 10);
    assert.equal(records.length, 1);
    const retry = records[0]!;
    assert.equal(retry.scope, scope.id);
    assert.equal(JSON.stringify(retry).includes("Please update"), false);
    const observation = f.store.get("workflow_evolution_observation", String(retry.observation_id));
    const stop = { ...base(f, session, turn), hook_event_name: "Stop" };
    capture.queueTerminalRetry(stop, scope, { observation });
    assert.throws(() => capture.queueTerminalRetry(stop, scope, { observation: { ...observation, outcome: "failed" } }), /observation conflict/);
    assert.throws(() => capture.consumeTerminalRetry(String(retry.id), `project:${"f".repeat(64)}`), /TerminalRetryInvalid/);
    f.store.find = ((kind: string, id: string, ...rest: unknown[]) => kind === "trace" && id === initialTrace.id
      ? null : originalFind(kind, id, ...rest as [])) as typeof f.store.find;
    try { assert.equal(capture.consumeTerminalRetry(String(retry.id), scope.id).status, "waiting_for_trace"); }
    finally { f.store.find = originalFind; }
    const reopened = await new CraftStore(f.store.paths).open();
    let completed: JsonObject;
    try {
      const resumed = new CodexHostTraceCapture(await CraftService.open(reopened));
      completed = resumed.consumeTerminalRetry(String(retry.id), scope.id);
    } finally { reopened.close(); }
    assert.equal(completed.status, "completed");
    assert.equal(completed.ticket_status, "candidate_request");
    assert.equal(f.store.get("experience_terminal_trace_retry", String(retry.id)).status, "completed");
    assert.equal(capture.consumeTerminalRetry(String(retry.id), scope.id).idempotent, true);
    assert.equal(f.store.list("experience_trace_distillation_ticket", 10).length, 1);
  } finally { await f.close(); }
});

test("late unverified Trace is recorded without claiming verified evidence", async () => {
  const { CodexHostTraceCapture } = await import("../core/interfaces/codex-host-trace-capture.ts");
  const f = await fixture();
  try {
    const session = "late-unverified-session", turn = "late-unverified-turn";
    await startTurn(f, session, turn);
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit-late", tool_response: { success: true } });
    const trace = f.store.list("trace", 100, row => row.session_id === session)[0]!;
    const originalFind = f.store.find.bind(f.store);
    let withheld = 2;
    f.store.find = ((kind: string, id: string, ...rest: unknown[]) => {
      if (kind === "trace" && id === trace.id && withheld > 0) { withheld--; return null; }
      return originalFind(kind, id, ...rest as []);
    }) as typeof f.store.find;
    try { await finish(f, session, turn); } finally { f.store.find = originalFind; }
    const retry = f.store.list("experience_terminal_trace_retry", 10)[0]!;
    assert.equal(retry.observation_id, null);
    const result = new CodexHostTraceCapture(f.service).consumeTerminalRetry(String(retry.id), String(codexProjectScope(f.projectRoot)!.id));
    assert.equal(result.terminal_status, "unverified");
    assert.equal(f.store.list("experience_trace_distillation_ticket", 10).length, 0);
  } finally { await f.close(); }
});

test("terminal retry refuses an Observation changed after enqueue", async () => {
  const { CodexHostTraceCapture } = await import("../core/interfaces/codex-host-trace-capture.ts");
  const f = await fixture();
  try {
    const session = "late-changed-session", turn = "late-changed-turn";
    const task = await verifiedRecovery(f, session, turn, false);
    const ticket = f.store.get("experience_trace_distillation_ticket", task.ticket_id);
    const ref = (ticket.observation_refs as JsonObject[])[0]!;
    const observation = f.store.get("workflow_evolution_observation", String(ref.id));
    const capture = new CodexHostTraceCapture(f.service), scope = codexProjectScope(f.projectRoot)!;
    capture.queueTerminalRetry({ ...base(f, session, turn), hook_event_name: "Stop" }, scope, { observation });
    const retry = f.store.list("experience_terminal_trace_retry", 10)[0]!;
    f.store.save("experience_terminal_trace_retry", String(retry.id), { ...retry, status: "pending" });
    f.store.save("workflow_evolution_observation", String(observation.id), { ...observation, outcome: "failed" });
    assert.throws(() => capture.consumeTerminalRetry(String(retry.id), scope.id), /TerminalRetryObservationChanged/);
    assert.equal(f.store.get("experience_terminal_trace_retry", String(retry.id)).status, "pending");
  } finally { await f.close(); }
});

test("a plain conversation without a Host tool closes its temporary Stop intent", async () => {
  const f = await fixture();
  try {
    const session = "plain-question-session", turn = "plain-question-turn";
    await startTurn(f, session, turn);
    await finish(f, session, turn);
    const records = f.store.list("experience_terminal_trace_retry", 10);
    assert.equal(records.length, 0);
    const scope = codexProjectScope(f.projectRoot)!;
    const partition = createHash("sha256").update(scope.id.slice("project:".length)).digest("hex");
    const path = join(f.store.paths.root, "project", partition, "trace", "tool-retry", "queue.db");
    const db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM stop_intent").get()!.n), 0); } finally { db.close(); }
    assert.equal((await readFile(path)).includes(Buffer.from(session)), false);
    const wal = await readFile(`${path}-wal`).catch(() => Buffer.alloc(0));
    assert.equal(wal.includes(Buffer.from(session)), false);
  } finally { await f.close(); }
});

test("Stop retains terminal intent when Trace commit fails and worker replay is idempotent", async () => {
  const { CodexHostTraceCapture } = await import("../core/interfaces/codex-host-trace-capture.ts");
  const f = await fixture();
  try {
    const session = "terminal-commit-stop", turn = "turn";
    await startTurn(f, session, turn); await failedCheck(f, session, turn);
    await f.bridge.handle("experience", { ...base(f, session, turn), hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit", tool_response: { success: true } });
    await passedCheck(f, session, turn);
    const original = f.store.traceTransaction.bind(f.store); let depth = 0, injected = false;
    f.store.traceTransaction = ((id: string, operation: () => unknown) => original(id, () => {
      depth++; try { const result = operation(); if (depth === 1 && !injected && f.store.list("trace_event", 100, event => event.event_kind === "task.terminal_verification").length) { injected = true; throw new Error("injected trace commit failure"); } return result; } finally { depth--; }
    })) as typeof f.store.traceTransaction;
    try { const stopped = await finish(f, session, turn); assert.equal(stopped.decision, undefined); }
    finally { f.store.traceTransaction = original; }
    assert.equal(injected, true);
    const pending = f.store.list("experience_terminal_trace_retry", 10)[0]!;
    assert.equal(pending.status, "pending");
    assert.equal(f.store.list("trace_event", 100, event => event.event_kind === "task.terminal_verification").length, 0);
    const scope = codexProjectScope(f.projectRoot)!;
    const capture = new CodexHostTraceCapture(f.service);
    assert.equal(capture.consumeTerminalRetry(String(pending.id), scope.id).status, "completed");
    assert.equal(capture.consumeTerminalRetry(String(pending.id), scope.id).idempotent, true);
    assert.equal(f.store.list("trace_event", 100, event => event.event_kind === "task.terminal_verification").length, 1);
    assert.equal(f.store.list("experience_trace_distillation_ticket", 100).length, 1);
  } finally { await f.close(); }
});

test("terminal retry replays after Experience completion fails following Trace commit", async () => {
  const { CodexHostTraceCapture } = await import("../core/interfaces/codex-host-trace-capture.ts");
  const f = await fixture();
  try {
    const session = "terminal-experience-failure", turn = "turn";
    await startTurn(f, session, turn); await failedCheck(f, session, turn); await passedCheck(f, session, turn);
    const capture = new CodexHostTraceCapture(f.service), scope = codexProjectScope(f.projectRoot)!;
    capture.queueTerminalRetry({ ...base(f, session, turn), hook_event_name: "Stop" }, scope, null);
    const retry = f.store.list("experience_terminal_trace_retry", 10)[0]!;
    const original = f.store.updateIfVersion.bind(f.store);
    f.store.updateIfVersion = ((kind: string, ...args: unknown[]) => {
      if (kind === "experience_terminal_trace_retry") throw new Error("injected experience commit failure");
      return original(kind, ...args as [string, number, JsonObject]);
    }) as typeof f.store.updateIfVersion;
    try { assert.throws(() => capture.consumeTerminalRetry(String(retry.id), scope.id), /injected experience commit failure/u); }
    finally { f.store.updateIfVersion = original; }
    assert.equal(f.store.get("experience_terminal_trace_retry", String(retry.id)).status, "pending");
    assert.equal(f.store.list("trace_event", 100, event => event.event_kind === "task.terminal_verification.unavailable").length, 1);
    assert.equal(capture.consumeTerminalRetry(String(retry.id), scope.id).status, "completed");
    assert.equal(f.store.list("trace_event", 100, event => event.event_kind === "task.terminal_verification.unavailable").length, 1);
  } finally { await f.close(); }
});

test("terminal evidence pins reject later Observation or Evidence revisions", async () => {
  for (const kind of ["observation", "evidence"] as const) {
    const f = await fixture();
    try {
      const { binding, ticket_id } = await verifiedRecovery(f, `pin-${kind}`, "turn");
      const ticket = f.store.get("experience_trace_distillation_ticket", ticket_id);
      const observation = f.store.get("workflow_evolution_observation", String((ticket.observation_refs as JsonObject[])[0]!.id));
      if (kind === "observation") f.store.save("workflow_evolution_observation", String(observation.id), { ...observation, updated_note: "changed" });
      else {
        const evidence = f.store.get("evidence", String((observation.evidence_ids as string[])[0]));
        f.store.save("evidence", String(evidence.id), { ...evidence, updated_note: "changed" });
      }
      const response = await f.call("craft_experience_trace_distill", { project_binding: binding.project_binding, ticket_id });
      assert.equal(response.isError, true);
      assert.match(JSON.stringify(response.content), /version changed/u);
    } finally { await f.close(); }
  }
});


test("hard exit after journal close leaves a recoverable unverified terminal intent", async () => {
  const f = await fixture();
  try {
    const session = "stop-hard-exit", turn = "turn";
    await startTurn(f, session, turn); await failedCheck(f, session, turn);
    const scope = codexProjectScope(f.projectRoot)!;
    const serviceUrl = pathToFileURL(join(process.cwd(), "core/service.ts")).href;
    const storeUrl = pathToFileURL(join(process.cwd(), "core/infrastructure/store.ts")).href;
    const pathsUrl = pathToFileURL(join(process.cwd(), "core/infrastructure/paths.ts")).href;
    const bridgeUrl = pathToFileURL(join(process.cwd(), "core/codex-hook-bridge.ts")).href;
    const code = `import {CraftService} from ${JSON.stringify(serviceUrl)}; import {CraftStore} from ${JSON.stringify(storeUrl)};
      import {craftPaths} from ${JSON.stringify(pathsUrl)}; import {CodexHookBridge} from ${JSON.stringify(bridgeUrl)};
      const store=await new CraftStore(craftPaths(${JSON.stringify(f.store.paths.root)})).open(); const bridge=new CodexHookBridge(await CraftService.open(store));
      const close=bridge.journal.close.bind(bridge.journal); bridge.journal.close=async (...args)=>{await close(...args); process.kill(process.pid,"SIGKILL");};
      await bridge.handle("experience",${JSON.stringify({ ...base(f, session, turn), hook_event_name: "Stop" })});`;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { env: { ...process.env, CRAFT_HOOK_MODE: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    let errors = ""; child.stderr!.on("data", data => { errors += String(data); });
    const signal = await new Promise<string | null>((resolveExit, reject) => { child.once("error", reject); child.once("exit", (_code, sig) => resolveExit(sig)); });
    assert.equal(signal, "SIGKILL", errors);
    const capture = f.bridge.traceCapture;
    markStopOwnerExited(f, scope.id);
    const pending = listDueStopIntents(f.store.paths.root, scope.id);
    assert.equal(pending.length, 1);
    const id = String(pending[0]!.id);
    assert.equal(capture.cleanupNoToolStopIntent(id, scope.id).status, "reopened");
    const recovered = capture.consumeTerminalRetry(id, scope.id);
    assert.equal(recovered.status, "completed"); assert.equal(recovered.terminal_status, "unverified");
    assert.equal(capture.consumeTerminalRetry(id, scope.id).idempotent, true);
    assert.equal(f.store.list("trace_event", 100, item => item.event_kind === "task.terminal_verification.unavailable").length, 1);
  } finally { await f.close(); }
});

test("Stop intent enqueue failure is diagnosed without closing the journal or inventing a terminal", async t => {
  const f = await fixture();
  try {
    const session = "stop-intent-failure", turn = "turn";
    await startTurn(f, session, turn); await failedCheck(f, session, turn);
    t.mock.method(f.bridge.traceCapture, "queueStopIntent", () => { throw new Error("injected queue unavailable"); });
    const reply = await finish(f, session, turn);
    assert.equal(reply.decision, undefined);
    const journal = await f.bridge.journal.find(base(f, session, turn));
    assert.equal(journal?.closed_at, undefined);
    assert.equal(f.store.list("experience_terminal_trace_retry", 100).length, 0);
    assert.equal(f.store.list("trace_event", 100, item => String(item.event_kind).startsWith("task.terminal_verification")).length, 0);
    assert(f.store.events("codex-hook").some(event => event.event_type === "codex_hook.failed"));
  } finally { t.mock.restoreAll(); await f.close(); }
});
