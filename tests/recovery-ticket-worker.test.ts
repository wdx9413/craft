import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModelProviderSpec, ModelTransport } from "../core/model-gateway.ts";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { runRecoveryTicketOnce } from "../deploy/experience-learning/recovery-ticket-worker.ts";
import { openOwnedLearningClients } from "../deploy/experience-learning/owned-client.ts";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { mintEvolutionProjectBinding } from "../core/evolution-project-binding.ts";
import { stableDigest } from "../core/digest.ts";
import { CodexHostTraceCapture } from "../core/interfaces/codex-host-trace-capture.ts";
import { enqueueToolTraceRetry, withStopIntent, writeStopIntent } from "../core/interfaces/codex-tool-trace-retry.ts";

const provider: ModelProviderSpec = { provider: "codex-cli", label: "test", protocol: "openai-compatible", host_managed_auth: true,
  base_url: "https://example.invalid/v1", api_key_env: "TEST_KEY", chat_path: "/chat/completions", models: { standard: "test-model" }, cost_hint: 0, supports_tools: false };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "craft-recovery-worker-")), rules = join(root, "rules.json");
  writeFileSync(rules, JSON.stringify([{ name: "private_marker", pattern: "PRIVATE_CUSTOMER" }]));
  const calls: Array<{ name: string; args: JsonObject }> = [];
  const responses: Record<string, JsonObject | ((args: JsonObject) => JsonObject)> = {};
  const client = { async call(name: string, args: JsonObject = {}): Promise<JsonObject> {
    calls.push({ name, args });
    if (name in responses) {
      const response = responses[name];
      return typeof response === "function" ? response(args) : response;
    }
    if (name === "craft_experience_recovery_list_internal") return { tickets: [{ scope: "project:test", ticket_id: "ticket" }] };
    if (name === "craft_evaluation_model_profile_ensure_single") return { status: "ready_for_adapter", profile: { id: "p", version: 1, provider: "codex-cli", model: "test-model" } };
    if (name === "craft_evaluation_model_profile_get") return { readiness: { status: "ready_for_adapter" } };
    if (name === "craft_experience_recovery_claim_internal") return { lease_token: "owned-lease", sources: [{ event_kind: "verification", status: "failed_then_passed" }] };
    if (name === "craft_experience_recovery_complete_internal") return { status: args.decision === "skip" ? "skipped" : "captured" };
    throw new Error("unexpected call");
  } };
  return { root, rules, client, calls, responses, env: { CRAFT_DATASEC_RULES: rules }, close() { rmSync(root, { recursive: true, force: true }); } };
}
function transport(response: string, callback?: () => void): ModelTransport {
  return { async complete() { callback?.(); return { text: response, model: "test-model", usage: { input_tokens: 1, output_tokens: 1 } }; } };
}

test("recovery worker fails closed with invalid DataSec configuration and never calls the model", async () => {
  let called = false;
  const result = await runRecoveryTicketOnce({ client: { async call() { called = true; return {}; } }, env: { CRAFT_DATASEC_RULES: "relative.json" }, transport: transport("{}") });
  assert.equal(result.status, "waiting_for_datasec_policy"); assert.equal(called, false);
});

test("recovery worker claims one scoped ticket and submits skip using its lease", async () => {
  const f = fixture();
  try {
    const result = await runRecoveryTicketOnce({ client: f.client, env: f.env, providers: [provider], transport: transport('{"decision":"skip"}') });
    assert.equal(result.status, "skipped");
    const completed = f.calls.find(call => call.name === "craft_experience_recovery_complete_internal");
    assert.equal(completed?.args.lease_token, "owned-lease"); assert.equal(completed?.args.scope, "project:test");
    assert.equal(completed?.args.decision, "skip");
  } finally { f.close(); }
});

test("recovery worker preserves claimed work on forged provenance or changed policy", async () => {
  const f = fixture();
  try {
    const section = { text: "a", provenance: "user_stated", source_refs: [] };
    const candidate = { title: section, applies_when: section, exclude_when: section, done_criteria: section, failure_handling: section, steps: [section], pitfalls: [], focus: [], exclude_topics: [] };
    const invalid = await runRecoveryTicketOnce({ client: f.client, env: f.env, providers: [provider], transport: transport(JSON.stringify({ decision: "candidate", candidate })) });
    assert.equal(invalid.status, "invalid_model_output");
    const changed = await runRecoveryTicketOnce({ client: f.client, env: f.env, providers: [provider], transport: transport('{"decision":"skip"}', () => writeFileSync(f.rules, JSON.stringify([{ name: "other", pattern: "other" }]))) });
    assert.equal(changed.status, "sensitive_content_rejected");
    assert.equal(f.calls.some(call => call.name === "craft_experience_recovery_complete_internal"), false);
  } finally { f.close(); }
});

test("recovery worker validates listing and waits for a usable host model", async () => {
  const f = fixture();
  const options = { client: f.client, env: f.env, providers: [provider], transport: transport('{"decision":"skip"}') };
  try {
    assert.equal((await runRecoveryTicketOnce({ client: f.client, env: f.env })).status, "waiting_for_model");
    f.responses.craft_experience_recovery_list_internal = {};
    await assert.rejects(runRecoveryTicketOnce(options), /RecoveryTicketListInvalid/);
    f.responses.craft_experience_recovery_list_internal = { tickets: [] };
    assert.equal((await runRecoveryTicketOnce(options)).status, "idle");
    f.responses.craft_experience_recovery_list_internal = { tickets: [{ scope: "project:test", ticket_id: 5 }] };
    await assert.rejects(runRecoveryTicketOnce(options), /RecoveryTicketInvalid/);
    delete f.responses.craft_experience_recovery_list_internal;
    for (const result of [{ status: "pending" }, { status: "ready_for_adapter", profile: null }, { status: "ready_for_adapter", profile: "invalid" }]) {
      f.responses.craft_evaluation_model_profile_ensure_single = result;
      assert.equal((await runRecoveryTicketOnce(options)).status, "waiting_for_model");
    }
    delete f.responses.craft_evaluation_model_profile_ensure_single;
    for (const result of [{}, { readiness: { status: "pending" } }]) {
      f.responses.craft_evaluation_model_profile_get = result;
      assert.equal((await runRecoveryTicketOnce(options)).status, "waiting_for_model");
    }
    delete f.responses.craft_evaluation_model_profile_get;
    const savedRules = process.env.CRAFT_DATASEC_RULES;
    try {
      process.env.CRAFT_DATASEC_RULES = f.rules;
      assert.equal((await runRecoveryTicketOnce({ client: f.client, transport: options.transport })).status, "skipped");
    } finally {
      if (savedRules === undefined) delete process.env.CRAFT_DATASEC_RULES;
      else process.env.CRAFT_DATASEC_RULES = savedRules;
    }
    assert.equal((await runRecoveryTicketOnce({ ...options, providers: [] })).reason, "host_model_required");
    f.responses.craft_evaluation_model_profile_get = { readiness: { status: "ready_for_adapter" }, provider: "invalid" };
    assert.equal((await runRecoveryTicketOnce({ ...options, providers: [] })).reason, "host_model_required");
    f.responses.craft_evaluation_model_profile_get = { readiness: { status: "ready_for_adapter" }, provider: { ...provider } };
    assert.equal((await runRecoveryTicketOnce({ ...options, providers: [] })).status, "skipped");
    delete f.responses.craft_evaluation_model_profile_get;
    assert.equal((await runRecoveryTicketOnce({ ...options, providers: [{ ...provider, host_managed_auth: false }] })).reason, "host_model_required");
    const denied = { ...options.transport, acquireCall: () => false };
    assert.equal((await runRecoveryTicketOnce({ ...options, transport: denied })).status, "waiting_for_budget");
  } finally { f.close(); }
});

test("recovery worker rejects invalid claims, sensitive sources and changing policy", async () => {
  const f = fixture();
  const options = { client: f.client, env: f.env, providers: [provider], transport: transport('{"decision":"skip"}') };
  try {
    for (const claim of [{ lease_token: 1, sources: [] }, { lease_token: "lease", sources: null }]) {
      f.responses.craft_experience_recovery_claim_internal = claim;
      await assert.rejects(runRecoveryTicketOnce(options), /RecoveryClaimInvalid/);
    }
    f.responses.craft_experience_recovery_claim_internal = { lease_token: "lease", sources: ["PRIVATE_CUSTOMER"] };
    assert.equal((await runRecoveryTicketOnce(options)).status, "sensitive_content_rejected");
    f.responses.craft_experience_recovery_claim_internal = { lease_token: "lease", sources: ["credential=abc"] };
    assert.equal((await runRecoveryTicketOnce(options)).status, "sensitive_content_rejected");
    f.responses.craft_experience_recovery_claim_internal = () => {
      writeFileSync(f.rules, JSON.stringify([{ name: "changed", pattern: "different" }]));
      return { lease_token: "lease", sources: [] };
    };
    assert.equal((await runRecoveryTicketOnce(options)).status, "sensitive_content_rejected");
    assert.equal(f.calls.some(call => call.name === "craft_experience_recovery_complete_internal"), false);
  } finally { f.close(); }
});

test("recovery worker validates model output before completing a ticket", async () => {
  const f = fixture();
  const options = { client: f.client, env: f.env, providers: [provider] };
  const section = { text: "检查结果", provenance: "inferred", source_refs: [] };
  const candidate = { title: section, applies_when: section, exclude_when: section, done_criteria: section, failure_handling: section, steps: [section], pitfalls: [] };
  try {
    const invalid = ["not json", "null", '{"decision":"other"}', '{"decision":"candidate"}',
      JSON.stringify({ decision: "candidate", candidate: { ...candidate, steps: null, pitfalls: null } }),
      ...[null, [], { ...section, provenance: "user_stated" }, { ...section, source_refs: "bad" }, { ...section, source_refs: ["source"] }]
        .map(title => JSON.stringify({ decision: "candidate", candidate: { ...candidate, title } }))];
    for (const response of invalid) {
      assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport(response) })).status, "invalid_model_output");
    }
    const sensitive = { ...candidate, title: { ...section, text: "PRIVATE_CUSTOMER" } };
    assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport(JSON.stringify({ decision: "candidate", candidate: sensitive })) })).status, "sensitive_content_rejected");
    assert.equal(f.calls.some(call => call.name === "craft_experience_recovery_complete_internal"), false);
    const result = await runRecoveryTicketOnce({ ...options, transport: transport('```json\n' + JSON.stringify({ decision: "candidate", candidate }) + '\n```') });
    assert.equal(result.status, "captured");
    const completed = f.calls.find(call => call.name === "craft_experience_recovery_complete_internal");
    assert.deepEqual(completed?.args.candidate, candidate);
    assert.equal(completed?.args.lease_token, "owned-lease");
    f.responses.craft_experience_recovery_complete_internal = { status: "unconfirmed" };
    await assert.rejects(runRecoveryTicketOnce({ ...options, transport: transport('{"decision":"skip"}') }), /RecoveryCompletionUnconfirmed/);
  } finally { f.close(); }
});

test("recovery worker rotates tickets after a failed attempt and retries later", async () => {
  const f = fixture();
  const options = { client: f.client, env: f.env, providers: [provider] };
  f.responses.craft_experience_recovery_list_internal = { tickets: [] };
  await runRecoveryTicketOnce({ ...options, transport: transport('{"decision":"skip"}') });
  f.responses.craft_experience_recovery_list_internal = args => {
    const tickets = ["a", "b", "c"].map(id => ({ scope: "project:test", ticket_id: `rotation-${id}` }));
    return { tickets: tickets.filter(ticket => ticket.ticket_id > String(args.after_id ?? "")) };
  };
  try {
    assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport("invalid") })).status, "invalid_model_output");
    for (let i = 0; i < 2; i++) assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport('{"decision":"skip"}') })).status, "skipped");
    assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport('{"decision":"skip"}') })).status, "idle");
    assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport('{"decision":"skip"}') })).status, "skipped");
    assert.deepEqual(f.calls.filter(call => call.name === "craft_experience_recovery_claim_internal").map(call => call.args.ticket_id), ["rotation-a", "rotation-b", "rotation-c", "rotation-a"]);
  } finally { f.close(); }
});

test("recovery worker eventually reaches tickets beyond a full failing page", async () => {
  const f = fixture();
  const tickets = Array.from({ length: 101 }, (_, index) => ({ scope: "project:test", ticket_id: `starvation-${String(index).padStart(3, "0")}` }));
  f.responses.craft_experience_recovery_list_internal = args => {
    const page = tickets.filter(ticket => ticket.ticket_id > String(args.after_id ?? "")).slice(0, 100);
    return { tickets: page, next_cursor: page.length === 100 ? page.at(-1)!.ticket_id : null };
  };
  const options = { client: f.client, env: f.env, providers: [provider] };
  try {
    for (let index = 0; index < 100; index++) {
      assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport("invalid") })).status, "invalid_model_output");
    }
    assert.equal((await runRecoveryTicketOnce({ ...options, transport: transport('{"decision":"skip"}') })).status, "skipped");
    assert.equal(f.calls.filter(call => call.name === "craft_experience_recovery_claim_internal").at(-1)?.args.ticket_id, "starvation-100");
  } finally { f.close(); }
});

test("owned recovery pages past closed tickets without exposing another project", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-recovery-pages-"));
  const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data") };
  const context = await openCapabilityService("context", env);
  const runtime = await openCapabilityService("runtime", env);
  const experience = await openCapabilityService("experience", env);
  const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
  try {
    context.store.create("scope_alias", "recovery-test-alias", { status: "active", alias_kind: "path", alias: root, alias_digest: stableDigest(root), scope });
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "test", turn_id: "turn", project_root: root, scope });
    const session = "late-session", turn = "late-turn";
    const task = `codex_hook_turn_${createHash("sha256").update(JSON.stringify({ scope, session_host: "codex", session_id: session, turn })).digest("hex").slice(-20)}`;
    const observation = experience.store.create("workflow_evolution_observation", "late-observation", { scope: scope.id, lifecycle: "accepted", outcome: "passed",
      source: { kind: "host:codex", id: task, session_id: session, scope: scope.id }, evidence_ids: ["evidence"] });
    new CodexHostTraceCapture(experience.service).queueTerminalRetry({ session_host: "codex", hook_event_name: "Stop", session_id: session, turn_id: turn }, scope, { observation });
    assert(existsSync(join(root, ".craft_data", "experience", "experience.db")));
    for (let index = 0; index < 100; index++) experience.store.create("experience_trace_distillation_ticket", `a-${String(index).padStart(3, "0")}`, { status: "skipped", project_scope_id: scope.id });
    experience.store.create("experience_trace_distillation_ticket", "b-authorized", { status: "background_pending", project_scope_id: scope.id });
    experience.store.create("experience_trace_distillation_ticket", "c-other", { status: "background_pending", project_scope_id: `project:${"b".repeat(64)}` });
    const clients = await openOwnedLearningClients(env);
    try {
      const first = await clients.experience.call("craft_experience_recovery_list_internal");
      assert.deepEqual(first.tickets, []);
      assert.equal(first.next_cursor, "a-099");
      const next = await clients.experience.call("craft_experience_recovery_list_internal", { after_id: first.next_cursor });
      assert.deepEqual(next.tickets, [{ ticket_id: "b-authorized", scope: scope.id }]);
      assert.equal(next.next_cursor, null);
      const pending = await clients.experience.call("craft_experience_terminal_retry_list_internal");
      const retries = pending.retries as JsonObject[];
      assert.equal(retries.length, 1);
      assert.equal((await clients.experience.call("craft_experience_terminal_retry_run_internal", retries[0])).status, "waiting_for_trace");
      await assert.rejects(clients.experience.call("craft_experience_terminal_retry_run_internal", { ...retries[0], scope: `project:${"b".repeat(64)}` }), /LearningProjectScopeForbidden/);
    } finally { clients.close(); }
  } finally { context.close(); experience.close(); runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owned cleanup handles disabled registered projects without recovering their work", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-stop-cleanup-pages-")), otherRoot = join(root, "other"), disabledRoot = join(root, "disabled");
  mkdirSync(otherRoot); mkdirSync(disabledRoot);
  const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data") };
  const context = await openCapabilityService("context", env), runtime = await openCapabilityService("runtime", env), experience = await openCapabilityService("experience", env);
  const a = { kind: "project" as const, id: `project:${"a".repeat(64)}` }, b = { kind: "project" as const, id: `project:${"b".repeat(64)}` }, c = { kind: "project" as const, id: `project:${"c".repeat(64)}` };
  try {
    for (const [scope, path] of [[a, root], [b, otherRoot], [c, disabledRoot]] as const) context.store.create("scope_alias", `cleanup-alias-${scope.id}`, { status: "active", alias_kind: "path", alias: path, alias_digest: stableDigest(path), scope });
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "cleanup", turn_id: "turn", project_root: root, scope: a });
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "disabled", turn_id: "turn", project_root: disabledRoot, scope: c });
    const enrollment = context.store.list("context_learning_enrollment", 100, item => (item.scope as JsonObject)?.id === c.id)[0]!;
    context.store.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "disabled" });
    const capture = new CodexHostTraceCapture(experience.service);
    const input = { session_host: "codex", hook_event_name: "Stop", session_id: "cleanup", turn_id: "turn" };
    const aId = capture.queueStopIntent(input, a)!, bId = capture.queueStopIntent(input, b)!, cId = capture.queueStopIntent(input, c)!;
    const tracedInput = { ...input, session_id: "disabled-with-trace" };
    const tracedId = capture.queueStopIntent(tracedInput, c)!;
    assert.equal(capture.captureTool({ ...tracedInput, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "traced-call" }, c).status, "captured");
    const pendingInput = { ...input, session_id: "disabled-pending" }, pendingId = capture.queueStopIntent(pendingInput, c)!;
    assert.equal(enqueueToolTraceRetry(env.CRAFT_DATA_DIR, c.id, { ...pendingInput, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "pending-call" }, 1024, 0).status, "queued");
    assert.equal(enqueueToolTraceRetry(env.CRAFT_DATA_DIR, c.id, { ...pendingInput, session_id: "disabled-orphan", hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "orphan-call" }, 1024, 0).status, "queued");
    const alias = context.store.get("scope_alias", `cleanup-alias-${c.id}`);
    context.store.save("scope_alias", String(alias.id), { ...alias, status: "revoked" });
    rmSync(disabledRoot, { recursive: true });
    for (const scope of [a, b, c]) {
      const partition = createHash("sha256").update(scope.id.slice("project:".length)).digest("hex");
      const db = new DatabaseSync(join(env.CRAFT_DATA_DIR, "project", partition, "trace", "tool-retry", "queue.db"));
      try { db.exec("UPDATE stop_intent SET host_pid=0,recover_after=0,expires_at=0; UPDATE retry SET host_pid=0,created_at=0"); } finally { db.close(); }
    }
    const clients = await openOwnedLearningClients(env);
    try {
      const statuses: unknown[] = [];
      for (let i = 0; i < 10; i++) statuses.push((await clients.experience.call("craft_experience_terminal_retry_cleanup_internal")).status);
      assert(statuses.includes("cleaned")); assert(statuses.includes("retired_inactive"));
      assert.equal(withStopIntent(env.CRAFT_DATA_DIR, a.id, aId, () => ({ action: "keep", status: "present" })).status, "not_found");
      assert.equal(withStopIntent(env.CRAFT_DATA_DIR, c.id, cId, () => ({ action: "keep", status: "present" })).status, "not_found");
      assert.equal(withStopIntent(env.CRAFT_DATA_DIR, c.id, tracedId, () => ({ action: "keep", status: "present" })).status, "not_found");
      assert.equal(withStopIntent(env.CRAFT_DATA_DIR, c.id, pendingId, () => ({ action: "keep", status: "present" })).status, "not_found");
      assert.equal(experience.store.find("experience_terminal_trace_retry", tracedId), null);
      const partition = createHash("sha256").update(c.id.slice("project:".length)).digest("hex");
      const db = new DatabaseSync(join(env.CRAFT_DATA_DIR, "project", partition, "trace", "tool-retry", "queue.db"), { readOnly: true });
      try { assert.equal(Number(db.prepare("SELECT count(*) AS n FROM retry").get()!.n), 0); assert(Number(db.prepare("SELECT count FROM retirement WHERE reason='project_inactive_expired'").get()!.count) >= 4); } finally { db.close(); }
      assert.equal(withStopIntent(env.CRAFT_DATA_DIR, b.id, bId, () => ({ action: "keep", status: "present" })).status, "present");
    } finally { clients.close(); }
  } finally { context.close(); runtime.close(); experience.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owned worker retries a pending WAL cleanup after an independent reader releases its snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-checkpoint-retry-")), env = { ...process.env, CRAFT_DATA_DIR: join(root, "data") };
  const context = await openCapabilityService("context", env), runtime = await openCapabilityService("runtime", env), experience = await openCapabilityService("experience", env);
  const scope = { kind: "project" as const, id: `project:${"c".repeat(64)}` };
  let reader: DatabaseSync | undefined;
  try {
    context.store.create("scope_alias", "checkpoint-alias", { status: "active", alias_kind: "path", alias: root, alias_digest: stableDigest(root), scope });
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "checkpoint", turn_id: "turn", project_root: root, scope });
    const event = { id: "checkpoint-id", session_id: "checkpoint-secret-session", turn_id: "turn", trace_id: "trace", task_id: "task" };
    assert.equal(writeStopIntent(env.CRAFT_DATA_DIR, scope.id, event).status, "queued");
    const partition = createHash("sha256").update(scope.id.slice("project:".length)).digest("hex");
    const path = join(env.CRAFT_DATA_DIR, "project", partition, "trace", "tool-retry", "queue.db");
    reader = new DatabaseSync(path);
    reader.exec("BEGIN; SELECT * FROM stop_intent");
    const result = withStopIntent(env.CRAFT_DATA_DIR, scope.id, event.id, () => ({ action: "remove", status: "reconciled" }));
    assert.equal(result.status, "reconciled");
    assert.equal(result.cleanup_status, "checkpoint_pending");
    reader.exec("COMMIT");
    const clients = await openOwnedLearningClients(env);
    try {
      const retried = await clients.experience.call("craft_experience_tool_trace_retry_internal");
      assert.equal(retried.status, "idle");
      assert.equal(retried.cleanup_status, undefined);
      assert.equal(readFileSync(path).includes(Buffer.from(event.session_id)), false);
      assert.equal((existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : Buffer.alloc(0)).includes(Buffer.from(event.session_id)), false);
    } finally { clients.close(); }
    reader.close(); reader = undefined;
  } finally { if (reader) { try { reader.close(); } catch {} } context.close(); runtime.close(); experience.close(); rmSync(root, { recursive: true, force: true }); }
});

test("recovery worker omits internal identifiers before privacy checks and model dispatch", async () => {
  const f = fixture();
  try {
    const syntheticId = "1234567890123456789012345678901234567890123456789012345678901234";
    f.responses.craft_experience_recovery_claim_internal = { lease_token: "owned-lease", sources: [{
      project_scope_id: `project:${syntheticId}`, session_id: syntheticId, trace_ref: { id: syntheticId, digest: syntheticId },
      event_refs: [{ id: syntheticId, verification_digest: syntheticId, event_kind: "host.tool.completed", status: "failed" }],
    }] };
    let body = "";
    const model: ModelTransport = { async complete(_provider, request) { body = JSON.stringify(request.body); return { text: '{"decision":"skip"}', model: "test-model", usage: { input_tokens: 1, output_tokens: 1 } }; } };
    const result = await runRecoveryTicketOnce({ client: f.client, env: f.env, providers: [provider], transport: model });
    assert.equal(result.status, "skipped");
    assert.equal(body.includes(syntheticId), false);
    assert.match(body, /host.tool.completed/u);
  } finally { f.close(); }
});

test("terminal retry scheduler advances past waiting work and reaches the next project ticket", async () => {
  const { runTerminalRetryOnce, learningWorkFound, learningPollInterval } = await import("../deploy/experience-learning/worker.ts");
  const calls: string[] = [];
  const client = { async call(name: string, args: JsonObject = {}): Promise<JsonObject> {
    if (name === "craft_experience_terminal_retry_list_internal") {
      const ids = ["terminal-a", "terminal-b"].filter(id => id > String(args.after_id ?? ""));
      return { retries: ids.map(retry_id => ({ retry_id, scope: "project:test" })), next_cursor: null };
    }
    calls.push(String(args.retry_id));
    return { status: args.retry_id === "terminal-a" ? "waiting_for_trace" : "completed" };
  } };
  const first = await runTerminalRetryOnce(client);
  assert.equal(first.status, "waiting_for_trace");
  assert.equal(learningWorkFound({ terminal_retry: first }), true);
  assert.equal(learningPollInterval(1_000, learningWorkFound({ terminal_retry: first }) ? 0 : 1), 1_000);
  const second = await runTerminalRetryOnce(client);
  assert.equal(second.status, "completed");
  assert.equal(learningWorkFound({ terminal_retry: second }), true);
  assert.deepEqual(calls, ["terminal-a", "terminal-b"]);
});

test("terminal retry scheduler rejects malformed listings and advances empty pages", async () => {
  const { runTerminalRetryOnce } = await import("../deploy/experience-learning/worker.ts");
  await assert.rejects(runTerminalRetryOnce({ async call() { return {}; } }), /TerminalRetryListInvalid/);
  await assert.rejects(runTerminalRetryOnce({ async call() { return { retries: [{}] }; } }), /TerminalRetryInvalid/);
  const cursors: unknown[] = [];
  const client = { async call(_name: string, args: JsonObject = {}) {
    cursors.push(args.after_id);
    return cursors.length === 1 ? { retries: [], next_cursor: "cursor-page" } : { retries: [], next_cursor: null };
  } };
  assert.equal((await runTerminalRetryOnce(client)).status, "idle");
  assert.equal((await runTerminalRetryOnce(client)).status, "idle");
  assert.equal(cursors[1], "cursor-page");
});
