import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { CraftService } from "../core/service.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CodexHookBridge } from "../core/codex-hook-bridge.ts";
import { codexProjectScope } from "../core/codex-hook-bridge.ts";
import { withClaudeCommandResult, withCodexCommandResult } from "../core/interfaces/codex-hook-command-result.ts";
import { CodexHostTraceCapture, codexHostTraceCapabilities } from "../core/interfaces/index.ts";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { stableDigest } from "../core/digest.ts";
import { LocalSupervisor } from "../core/supervisor.ts";
import { enqueueToolTraceRetry, listDueStopIntents, processToolTraceRetry, withStopIntent } from "../core/interfaces/codex-tool-trace-retry.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-codex-trace-"));
  const previousHookMode = process.env.CRAFT_HOOK_MODE;
  process.env.CRAFT_HOOK_MODE = "1";
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const service = new CraftService(store);
  service.scopeIdentityResolveProject({ project_root: projectRoot });
  const supervisor = new LocalSupervisor(service, store.paths);
  await supervisor.start();
  return { root, projectRoot, service, store, close: async () => {
    await supervisor.close();
    store.close();
    if (previousHookMode === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = previousHookMode;
    await rm(root, { recursive: true, force: true });
  } };
}

test("terminal verification reads its own Trace when another project is unavailable", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service), scope = codexProjectScope(f.projectRoot)!;
    const input = { cwd: f.projectRoot, session_host: "codex", session_id: "isolated-session", turn_id: "isolated-turn",
      hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "isolated-call", tool_input: { command: "check" }, tool_response: "done" };
    const trace = capture.captureTool(input, scope);
    const stop = { ...input, hook_event_name: "Stop" };
    assert.equal(capture.recordTerminalVerification(stop, scope, null).status, "unverified");
    f.service.traceFinalize({ trace_id: trace.trace_id, status: "completed", summary: "Finished" });
    const otherRoot = join(f.root, "other-project"); await mkdir(otherRoot);
    f.service.scopeIdentityResolveProject({ project_root: otherRoot });
    const otherScope = codexProjectScope(otherRoot)!;
    capture.captureTool({ ...input, cwd: otherRoot, session_id: "other-session" }, otherScope);
    await rm(otherRoot, { recursive: true });
    const repeated = capture.recordTerminalVerification(stop, scope, null);
    assert.equal(repeated.status, "unverified");
    assert.equal(repeated.idempotent, true);
    await rm(f.projectRoot, { recursive: true });
    assert.throws(() => capture.recordTerminalVerification(stop, scope, null), /unavailable|LIFECYCLE_BLOCKED/u);
  } finally { await f.close(); }
});

test("busy tool capture queues a content-free retry and later records the event", async t => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service, undefined, true);
    const input = { cwd: f.projectRoot, session_host: "codex", session_id: "retry-session", turn_id: "retry-turn", hook_event_name: "PostToolUse", tool_use_id: "retry-call", tool_name: "Bash", tool_input: { command: "private command" }, tool_response: "private output" };
    const original = bridge.traceCapture.captureTool.bind(bridge.traceCapture);
    const mock = t.mock.method(bridge.traceCapture, "captureTool", () => { throw Object.assign(new Error("database is locked"), { code: "STORAGE_BUSY" }); });
    const result = await bridge.handle("experience", input);
    assert.equal((result.trace_capture as Record<string, unknown>)?.status, "queued");
    mock.mock.restore();
    await new Promise(resolve => setTimeout(resolve, 2_100));
    const scope = codexProjectScope(f.projectRoot)!;
    const drained = processToolTraceRetry(f.store.paths.root, scope.id, event => original(event, scope));
    assert.equal(drained.status, "replayed_degraded_unknown");
    const traces = f.store.list("trace", 100);
    assert.equal(traces.length, 1);
    const events = f.store.list("trace_event", 100);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.status, "unknown");
    assert.equal((events[0]!.action_contract as Record<string, unknown>).verification_digest, undefined);
  } finally { await f.close(); }
});

test("terminal retry waits for finalization and recovers an interrupted finalization", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const scope = codexProjectScope(f.projectRoot)!;
    const input = { cwd: f.projectRoot, session_host: "codex", session_id: "finalization-session", turn_id: "finalization-turn", hook_event_name: "Stop" };
    const id = capture.queueTerminalRetry(input, scope, null)!;
    const pending = f.store.get("experience_terminal_trace_retry", id);
    f.store.updateIfVersion("experience_terminal_trace_retry", id, Number(pending.version), { ...pending, status: "awaiting_finalization", recover_after_ms: Date.now() + 60_000 });
    assert.equal(capture.consumeTerminalRetry(id, scope.id).status, "waiting_for_finalization");
    const waiting = f.store.get("experience_terminal_trace_retry", id);
    assert.equal(waiting.status, "awaiting_finalization");
    f.store.updateIfVersion("experience_terminal_trace_retry", id, Number(waiting.version), { ...waiting, recover_after_ms: 0 });
    assert.equal(capture.consumeTerminalRetry(id, scope.id).status, "waiting_for_trace");
    const recovered = f.store.get("experience_terminal_trace_retry", id);
    assert.equal(recovered.status, "pending");
    assert.equal(recovered.recovery_reason, "finalization_interrupted");
    assert.throws(() => capture.consumeTerminalRetry(id, `project:${"b".repeat(64)}`), /TerminalRetryInvalid/u);
  } finally { await f.close(); }
});

test("terminal retry accepts a late observation once and rejects conflicting evidence", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const scope = codexProjectScope(f.projectRoot)!;
    const input = { cwd: f.projectRoot, session_host: "codex", session_id: "late-observation-session", turn_id: "late-observation-turn", hook_event_name: "Stop" };
    const id = capture.queueTerminalRetry(input, scope, null)!;
    const initial = f.store.get("experience_terminal_trace_retry", id);
    f.store.updateIfVersion("experience_terminal_trace_retry", id, Number(initial.version), { ...initial, status: "completed" });
    assert.deepEqual(capture.consumeTerminalRetry(id, scope.id), { status: "completed", idempotent: true });
    const accepted = { observation: { id: "late-observation", outcome: "passed" } };
    assert.equal(capture.queueTerminalRetry(input, scope, accepted), id);
    assert.equal(f.store.get("experience_terminal_trace_retry", id).status, "pending");
    assert.equal(capture.queueTerminalRetry(input, scope, accepted), id);
    assert.throws(() => capture.queueTerminalRetry(input, scope, { observation: { id: "conflicting-observation", outcome: "failed" } }), /Terminal retry observation conflict/u);
    assert.equal(f.store.get("experience_terminal_trace_retry", id).observation_id, "late-observation");
  } finally { await f.close(); }
});

test("a repeated Stop resumes an awaiting or no-tool terminal retry", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const scope = codexProjectScope(f.projectRoot)!;
    const input = { cwd: f.projectRoot, session_host: "codex", session_id: "resume-stop", turn_id: "resume-turn", hook_event_name: "Stop" };
    const id = capture.queueTerminalRetry(input, scope, null)!;
    for (const previousStatus of ["awaiting_finalization", "no_tool_completed"]) {
      const previous = f.store.get("experience_terminal_trace_retry", id);
      f.store.updateIfVersion("experience_terminal_trace_retry", id, Number(previous.version), { ...previous, status: previousStatus });
      assert.equal(capture.queueTerminalRetry(input, scope, null), id);
      const resumed = f.store.get("experience_terminal_trace_retry", id);
      assert.equal(resumed.status, "pending");
      assert.equal(resumed.observation_id, null);
    }
  } finally { await f.close(); }
});

test("concurrent Host tool Hooks report their actual outcome and queued events remain recoverable", async t => {
  const f = await fixture();
  const originalNow = Date.now;
  try {
    const scope = codexProjectScope(f.projectRoot)!;
    const url = (p: string) => JSON.stringify(pathToFileURL(join(process.cwd(), p)).href);
    const imports = `import {CraftStore} from ${url("core/infrastructure/store.ts")};import {craftPaths} from ${url("core/infrastructure/paths.ts")};import {CraftService} from ${url("core/service.ts")};import {CodexHookBridge} from ${url("core/codex-hook-bridge.ts")};`;
    const run = async (worker: number) => {
      const code = `${imports}const store=await new CraftStore(craftPaths(${JSON.stringify(f.store.paths.root)})).open();const service=new CraftService(store);const bridge=new CodexHookBridge(service,undefined,true);const results=[];for(let i=0;i<4;i++){const start=performance.now();const result=await bridge.handle('experience',{cwd:${JSON.stringify(f.projectRoot)},session_host:'codex',session_id:'stress-session',turn_id:'stress-turn',hook_event_name:'PostToolUse',tool_name:'Edit',tool_use_id:'worker-${worker}-'+i});results.push({status:result.trace_capture?.status??(result.systemMessage?'error':'missing'),ms:performance.now()-start});}console.log(JSON.stringify(results));store.close();`;
      const result = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { timeout: 60_000, env: { ...process.env, CRAFT_CONTINUOUS_LEARNING: "0", CRAFT_TRACE_RETENTION_WORKER: "0", CRAFT_EXPERIENCE_ASSET_MIGRATION: "0" } });
      return JSON.parse(result.stdout) as Array<{ status: string; ms: number }>;
    };
    const started = performance.now();
    const results = (await Promise.all(Array.from({ length: 8 }, (_, i) => run(i)))).flat();
    assert.equal(results.length, 32);
    const counts = Object.fromEntries([...new Set(results.map(item => item.status))].map(status => [status, results.filter(item => item.status === status).length]));
    const capture = new CodexHostTraceCapture(f.service);
    Date.now = () => originalNow() + 10_000;
    let recovered = 0;
    for (let i = 0; i < 100; i++) {
      const result = processToolTraceRetry(f.store.paths.root, scope.id, event => capture.captureTool(event, scope, true));
      if (result.status === "idle") break;
      if (result.status === "replayed_degraded_unknown") recovered++;
    }
    const events = f.store.list("trace_event", 100, row => row.event_kind === "host.tool.completed" && row.source === "codex");
    assert.equal(events.length, Number(counts.captured ?? 0) + recovered);
    assert.equal(new Set(events.map(event => event.id)).size, events.length);
    const timings = results.map(item => item.ms).sort((a, b) => a - b);
    t.diagnostic(`host_processes=8 events=32 elapsed_ms=${Math.round(performance.now() - started)} hook_p95_ms=${Math.round(timings[Math.ceil(timings.length * .95) - 1]!)} hook_p99_ms=${Math.round(timings[Math.ceil(timings.length * .99) - 1]!)} outcomes=${JSON.stringify(counts)} recovered=${recovered} trace_events=${events.length}`);
  } finally { Date.now = originalNow; await f.close(); }
});

test("Stop cannot finalize a turn while its already-observed tool event is in flight", async t => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service, undefined, true);
    const base = { cwd: f.projectRoot, session_host: "codex", session_id: "racing-session", turn_id: "racing-turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "do work" });
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "do work" });
    let release!: () => void, ready!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const marked = new Promise<void>(resolve => { ready = resolve; });
    const original = bridge.journal.record.bind(bridge.journal);
    t.mock.method(bridge.journal, "record", async (...args: Parameters<typeof bridge.journal.record>) => { await original(...args); ready(); await waiting; });
    const running = bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_use_id: "racing-call", tool_name: "Edit" });
    await marked;
    const stopped = await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
    assert.notEqual((stopped.trace_capture as Record<string, unknown> | undefined)?.status, "verified");
    assert.equal(f.store.list("trace_event", 100).filter(event => event.event_kind === "host.tool.completed").length, 0);
    release();
    const result = await running;
    assert.equal((result.trace_capture as Record<string, unknown>).status, "captured");
    assert.equal(f.store.list("trace_event", 100).filter(event => event.event_kind === "host.tool.completed").length, 1);
  } finally { await f.close(); }
});

test("separate Host, Stop and worker processes preserve an in-flight event", async t => {
  const f = await fixture();
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const bridge = new CodexHookBridge(f.service, undefined, true);
    const base = { cwd: f.projectRoot, session_host: "codex", session_id: "multiprocess-session", turn_id: "multiprocess-turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "do work" });
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "do work" });
    const url = (p: string) => JSON.stringify(pathToFileURL(join(process.cwd(), p)).href);
    const imports = `import {CraftStore} from ${url("core/infrastructure/store.ts")}; import {craftPaths} from ${url("core/infrastructure/paths.ts")}; import {CraftService} from ${url("core/service.ts")}; import {CodexHookBridge,codexProjectScope} from ${url("core/codex-hook-bridge.ts")}; import {CodexHostTraceCapture} from ${url("core/interfaces/codex-host-trace-capture.ts")}; import {processToolTraceRetry} from ${url("core/interfaces/codex-tool-trace-retry.ts")};`;
    const init = `const store=await new CraftStore(craftPaths(${JSON.stringify(f.store.paths.root)})).open();const service=new CraftService(store);const bridge=new CodexHookBridge(service,undefined,true);const base=${JSON.stringify(base)};`;
    const toolCode = `${imports}${init}const original=bridge.journal.record.bind(bridge.journal);bridge.journal.record=async(...args)=>{await original(...args);process.stdout.write("MARKER\\n");await new Promise(resolve=>process.stdin.once("data",resolve));};const result=await bridge.handle("experience",{...base,hook_event_name:"PostToolUse",tool_name:"Edit",tool_use_id:"multiprocess-call"});process.stdout.write(JSON.stringify(result.trace_capture)+"\\n");store.close();`;
    const run = (code: string) => promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { timeout: 30_000, env: { ...process.env, CRAFT_CONTINUOUS_LEARNING: "0", CRAFT_TRACE_RETENTION_WORKER: "0", CRAFT_EXPERIENCE_ASSET_MIGRATION: "0" } });
    const started = performance.now();
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", toolCode], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, CRAFT_CONTINUOUS_LEARNING: "0", CRAFT_TRACE_RETENTION_WORKER: "0", CRAFT_EXPERIENCE_ASSET_MIGRATION: "0" } });
    children.push(child);
    const [marker] = await once(child.stdout!, "data");
    assert.equal(String(marker).trim(), "MARKER");
    const stopCode = `${imports}${init}const result=await bridge.handle("experience",{...base,hook_event_name:"Stop"});console.log(JSON.stringify(result.trace_capture??{}));store.close();`;
    const workerCode = `${imports}${init}const scope=codexProjectScope(base.cwd);const result=processToolTraceRetry(store.paths.root,scope.id,event=>new CodexHostTraceCapture(service).captureTool(event,scope,true));console.log(JSON.stringify(result));store.close();`;
    const [stop, worker] = await Promise.all([run(stopCode), run(workerCode)]);
    assert.notEqual(JSON.parse(stop.stdout).status, "verified");
    assert(["idle", "waiting"].includes(JSON.parse(worker.stdout).status));
    const childOutput = once(child.stdout!, "data");
    const childExit = once(child, "exit");
    child.stdin!.end("continue\n");
    const [data] = await childOutput;
    assert.equal(JSON.parse(String(data)).status, "captured");
    const [code] = await childExit;
    assert.equal(code, 0);
    const events = f.store.list("trace_event", 100).filter(event => event.event_kind === "host.tool.completed");
    assert.equal(events.length, 1);
    t.diagnostic(`host=1 stop=1 worker=1 elapsed_ms=${Math.round(performance.now()-started)} tool_events=${events.length} worker=${JSON.parse(worker.stdout).status}`);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await f.close();
  }
});

test("a killed Stop process leaves a recoverable temporary intent without inventing verification", async () => {
  const f = await fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const bridge = new CodexHookBridge(f.service, undefined, true);
    const base = { cwd: f.projectRoot, session_host: "codex", session_id: "kill-stop-session", turn_id: "kill-stop-turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "do work" });
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "do work" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_use_id: "kill-stop-call", tool_name: "Edit" });
    const url = (p: string) => JSON.stringify(pathToFileURL(join(process.cwd(), p)).href);
    const code = `import {CraftStore} from ${url("core/infrastructure/store.ts")};import {craftPaths} from ${url("core/infrastructure/paths.ts")};import {CraftService} from ${url("core/service.ts")};import {CodexHookBridge} from ${url("core/codex-hook-bridge.ts")};const store=await new CraftStore(craftPaths(${JSON.stringify(f.store.paths.root)})).open();const bridge=new CodexHookBridge(new CraftService(store),undefined,true);bridge.journal.close=async()=>{console.log("MARKER");setInterval(()=>{},1000);await new Promise(()=>{});};await bridge.handle("experience",{...${JSON.stringify(base)},hook_event_name:"Stop"});`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, CRAFT_CONTINUOUS_LEARNING: "0", CRAFT_TRACE_RETENTION_WORKER: "0", CRAFT_EXPERIENCE_ASSET_MIGRATION: "0" } });
    const [data] = await once(child.stdout!, "data");
    assert.equal(String(data).trim(), "MARKER");
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    const scope = codexProjectScope(f.projectRoot)!;
    const due = listDueStopIntents(f.store.paths.root, scope.id, Date.now() + 120_001);
    assert.equal(due.length, 1);
    const id = String(due[0]!.id);
    assert.equal(bridge.traceCapture.cleanupNoToolStopIntent(id, scope.id, Date.now() + 120_001).status, "reopened");
    const result = bridge.traceCapture.consumeTerminalRetry(id, scope.id);
    assert.equal(result.status, "completed");
    assert.equal((result.terminal as Record<string, unknown>).status, "unverified");
    assert.equal(withStopIntent(f.store.paths.root, scope.id, id, () => ({ action: "keep", status: "present" })).status, "not_found");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await f.close();
  }
});

async function verifiedCodexCommand(f: Awaited<ReturnType<typeof fixture>>, identity: Record<string, string>, toolUseId: string, exitCode = 0) {
  const sessions = join(f.root, "sessions");
  await mkdir(sessions, { recursive: true });
  const transcriptPath = join(sessions, `rollout-${identity.session_id}.jsonl`);
  const command = "pnpm test";
  const completion = { type: "event_msg", payload: { type: "item_completed", thread_id: identity.session_id, turn_id: identity.turn_id,
    item: { type: "CommandExecution", id: toolUseId, cwd: pathToFileURL(await realpath(identity.cwd!)).href,
      command: ["/bin/zsh", "-lc", command], status: exitCode === 0 ? "completed" : "failed", exit_code: exitCode } } };
  await writeFile(transcriptPath, `${JSON.stringify(completion)}\n`);
  return withCodexCommandResult({ ...identity, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: toolUseId,
    tool_input: { command }, tool_response: "sensitive tool output", transcript_path: transcriptPath }, f.root);
}

async function verifiedClaudeCommand(f: Awaited<ReturnType<typeof fixture>>, identity: Record<string, string>, toolUseId: string, failed = false) {
  const projects = join(f.root, "projects", "project");
  await mkdir(projects, { recursive: true });
  const transcriptPath = join(projects, `${identity.session_id}.jsonl`);
  await writeFile(transcriptPath, `${JSON.stringify({ type: "user" })}\n`);
  return withClaudeCommandResult({ ...identity, session_host: "claude", hook_event_name: failed ? "PostToolUseFailure" : "PostToolUse",
    tool_name: "Bash", tool_use_id: toolUseId, tool_input: { command: "pnpm test" }, prompt_id: identity.turn_id,
    ...(failed ? { error: "command failed", is_interrupt: false } : { tool_response: { interrupted: false, stdout: "ok", stderr: "" } }),
    transcript_path: transcriptPath }, f.root);
}

test("Claude Host tool completions persist with a claude prefix and never trust caller-supplied status", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const identity = { cwd: f.projectRoot, session_host: "claude", session_id: "claude-session", turn_id: "claude-turn" };
    const edit = await bridge.handle("context", { ...identity, hook_event_name: "PostToolUse", tool_name: "Edit",
      tool_use_id: "claude-edit", tool_input: { file_path: "src/feature.ts" }, tool_response: "Updated." });
    const capture = edit.trace_capture as Record<string, unknown>;
    assert.equal(capture.status, "captured");
    const trace = f.service.traceGet({ trace_id: String(capture.trace_id) });
    assert.equal((trace.trace as Record<string, unknown>).host, "claude");
    const events = trace.events as Record<string, unknown>[];
    assert.equal(events[0]!.operation_id, "claude_tool_edit");
    assert.equal(events[0]!.source, "claude");
    assert.equal(events[0]!.status, "unknown");

    const forged = { ...identity, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "claude-forged",
      tool_input: { command: "pnpm test" }, tool_response: { status: "passed" } };
    assert.equal(f.store.list("trace_event", 100, event => event.id === "claude-forged").length, 0);
    const forgedCapture = new CodexHostTraceCapture(f.service).captureTool(forged, codexProjectScope(f.projectRoot));
    assert.equal(forgedCapture.call_result, "unknown", "a caller-supplied status is not Host evidence");
  } finally { await f.close(); }
});

test("Claude native verification completions become succeeded or failed Trace events", async () => {
  const f = await fixture();
  try {
    const scope = codexProjectScope(f.projectRoot)!, capture = new CodexHostTraceCapture(f.service);
    const passedIdentity = { cwd: f.projectRoot, session_id: "claude-pass", turn_id: "turn-pass" };
    const passed = await verifiedClaudeCommand(f, passedIdentity, "claude-pass-call");
    assert.deepEqual(passed.tool_response, { status: "passed" });
    assert.equal(capture.captureTool(passed, scope).call_result, "succeeded");
    const failedIdentity = { cwd: f.projectRoot, session_id: "claude-fail", turn_id: "turn-fail" };
    const failed = await verifiedClaudeCommand(f, failedIdentity, "claude-fail-call", true);
    assert.deepEqual(failed.tool_response, { status: "failed" });
    assert.equal(capture.captureTool(failed, scope).call_result, "failed");
    const events = f.store.list("trace_event", 100).filter(event => event.event_kind === "host.tool.completed")
      .sort((left, right) => String(left.trace_id).localeCompare(String(right.trace_id)));
    assert.deepEqual([...new Set(events.map(event => event.status))].sort(), ["failed", "succeeded"]);
    assert(events.every(event => event.operation_id === "claude_tool_bash" && event.source === "claude"));
  } finally { await f.close(); }
});

test("Claude Stop records terminal verification on the Claude trace", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const identity = { cwd: f.projectRoot, session_host: "claude", session_id: "claude-stop", turn_id: "claude-stop-turn" };
    const tool = await bridge.handle("context", { ...identity, hook_event_name: "PostToolUse", tool_name: "Edit",
      tool_use_id: "claude-stop-call", tool_input: { file_path: "src/feature.ts" }, tool_response: "Updated." });
    const traceId = String((tool.trace_capture as Record<string, unknown>).trace_id);
    const stop = await bridge.handle("context", { ...identity, hook_event_name: "Stop" });
    assert.equal((stop.trace_capture as Record<string, unknown> | undefined)?.status, "unverified");
    const events = f.service.traceGet({ trace_id: traceId }).events as Record<string, unknown>[];
    assert.deepEqual(events.map(event => event.event_kind), ["host.tool.completed", "task.terminal_verification.unavailable"]);
    assert.equal(events[1]!.operation_id, "claude_task_terminal_verification");
    assert.equal(events[1]!.source, "claude");
  } finally { await f.close(); }
});

test("replay reconciles an already committed verified event without accepting a different tool", async () => {
  const f = await fixture();
  try {
    const identity = { cwd: f.projectRoot, session_host: "codex", session_id: "retry-committed", turn_id: "turn" };
    const verified = await verifiedCodexCommand(f, identity, "committed-call", 0);
    const scope = codexProjectScope(f.projectRoot)!;
    const capture = new CodexHostTraceCapture(f.service);
    assert.equal(capture.captureTool(verified, scope).call_result, "succeeded");
    assert.equal(enqueueToolTraceRetry(f.store.paths.root, scope.id, verified, 1024, 0).status, "queued");
    assert.equal(processToolTraceRetry(f.store.paths.root, scope.id, event => capture.captureTool(event, scope, true)).status, "replayed_degraded_unknown");
    assert.equal(f.store.list("trace_event", 100)[0]!.status, "succeeded");
    assert.equal(enqueueToolTraceRetry(f.store.paths.root, scope.id, { ...verified, tool_name: "Edit" }, 1024, 0).status, "queued");
    const mismatch = processToolTraceRetry(f.store.paths.root, scope.id, event => capture.captureTool(event, scope, true));
    assert.equal(mismatch.status, "waiting");
    assert.equal(mismatch.reason_code, "event_identity_conflict");
    assert.equal(f.store.list("trace_event", 100).length, 1);
  } finally { await f.close(); }
});

test("no-tool Stop intent expires without deleting a late tool or its evidence", async () => {
  const f = await fixture();
  try {
    const scope = codexProjectScope(f.projectRoot)!, capture = new CodexHostTraceCapture(f.service);
    const stopped = { session_host: "codex", hook_event_name: "Stop", session_id: "empty-session", turn_id: "empty-turn" };
    const id = capture.queueStopIntent(stopped, scope)!;
    assert.equal(capture.settleNoToolStopIntent(id, scope.id, 1_000).status, "no_tool_completed");
    assert.equal(capture.settleNoToolStopIntent(id, scope.id, 1_000).status, "not_found");
    assert.equal(f.store.find("experience_terminal_trace_retry", id), null);
    const partition = createHash("sha256").update(scope.id.slice("project:".length)).digest("hex");
    const queueDb = join(f.store.paths.root, "project", partition, "trace", "tool-retry", "queue.db");
    assert.equal((await readFile(queueDb)).includes(Buffer.from("empty-session")), false);
    const wal = await readFile(`${queueDb}-wal`).catch(() => Buffer.alloc(0));
    assert.equal(wal.includes(Buffer.from("empty-session")), false);

    const lateStop = { ...stopped, session_id: "late-session" };
    const lateId = capture.queueStopIntent(lateStop, scope)!;
    const lateEvent = { ...lateStop, hook_event_name: "PostToolUse", tool_use_id: "late-call", tool_name: "Edit" };
    assert.equal(enqueueToolTraceRetry(f.store.paths.root, scope.id, lateEvent, 1024, 0).status, "queued");
    assert.equal(capture.settleNoToolStopIntent(lateId, scope.id, 1_000).status, "waiting_for_tool_trace");
    const db = new DatabaseSync(queueDb); try { db.exec("UPDATE stop_intent SET host_pid=0,recover_after=0"); } finally { db.close(); }
    assert.equal(capture.cleanupNoToolStopIntent(lateId, scope.id, 86_401_001).status, "waiting_for_tool_trace");
    assert.equal(processToolTraceRetry(f.store.paths.root, scope.id, event => capture.captureTool(event, scope, true)).status, "replayed_degraded_unknown");
    assert.equal(capture.cleanupNoToolStopIntent(lateId, scope.id, 86_401_001).status, "reopened");
    assert.equal(f.store.get("experience_terminal_trace_retry", lateId).status, "pending");
    assert.equal(f.store.list("trace_event", 100).filter(event => event.event_kind === "host.tool.completed").length, 1);
  } finally { await f.close(); }
});

test("no-tool Stop intent is retained if its queue directory cannot be trusted", async () => {
  const f = await fixture();
  try {
    const scope = codexProjectScope(f.projectRoot)!, capture = new CodexHostTraceCapture(f.service);
    const input = { session_host: "codex", hook_event_name: "Stop", session_id: "unsafe-session", turn_id: "unsafe-turn" };
    const id = capture.queueStopIntent(input, scope)!;
    const projectDir = createHash("sha256").update(scope.id.slice("project:".length)).digest("hex");
    const traceDir = join(f.store.paths.root, "project", projectDir, "trace");
    await rename(join(traceDir, "tool-retry"), join(traceDir, "tool-retry-saved"));
    await symlink(f.projectRoot, join(traceDir, "tool-retry"), "dir");
    assert.throws(() => capture.settleNoToolStopIntent(id, scope.id), /UnsafeRetryDirectory/u);
    await unlink(join(traceDir, "tool-retry"));
    await rename(join(traceDir, "tool-retry-saved"), join(traceDir, "tool-retry"));
    assert.equal(withStopIntent(f.store.paths.root, scope.id, id, () => ({ action: "keep", status: "preserved" })).status, "preserved");
  } finally { await f.close(); }
});

test("Stop cleanup refuses mismatched task identity and retains the intent", async () => {
  const f = await fixture();
  try {
    const scope = codexProjectScope(f.projectRoot)!, capture = new CodexHostTraceCapture(f.service);
    const id = capture.queueStopIntent({ session_host: "codex", hook_event_name: "Stop", session_id: "identity-session", turn_id: "identity-turn" }, scope)!;
    const partition = createHash("sha256").update(scope.id.slice("project:".length)).digest("hex");
    const path = join(f.store.paths.root, "project", partition, "trace", "tool-retry", "queue.db");
    const db = new DatabaseSync(path);
    try { db.prepare("UPDATE stop_intent SET event=json_set(event,'$.task_id','other-task') WHERE id=?").run(id); } finally { db.close(); }
    assert.throws(() => capture.settleNoToolStopIntent(id, scope.id), /TerminalRetryInvalid/u);
    assert.equal(withStopIntent(f.store.paths.root, scope.id, id, () => ({ action: "keep", status: "preserved" })).status, "preserved");
  } finally { await f.close(); }
});

test("Codex Hook can start an exact turn Trace idempotently and rejects incomplete identity", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const identity = { session_host: "codex", session_id: "presented-session", turn_id: "presented-turn" };
    const scope = codexProjectScope(f.projectRoot)!;
    const first = capture.ensureTurnTrace(identity, scope);
    const duplicate = capture.ensureTurnTrace(identity, scope);
    assert.equal(first.status, "captured");
    assert.equal(first.idempotent, false);
    assert.equal(duplicate.status, "captured");
    assert.equal(duplicate.idempotent, true);

    const trace = f.service.traceGet({ trace_id: first.trace_id as string });
    assert.equal((trace.trace as Record<string, unknown>).host, "codex");
    assert.deepEqual((trace.trace as Record<string, unknown>).project_scope, scope);
    assert.equal((trace.trace as Record<string, unknown>).session_id, "presented-session");
    assert.equal((trace.trace as Record<string, unknown>).turn_id, "presented-turn");
    assert.equal((trace.events as unknown[]).length, 0);

    assert.deepEqual(capture.ensureTurnTrace({ ...identity, turn_id: undefined }, scope), {
      status: "rejected", reason_code: "missing_task_identity",
    });
    assert.deepEqual(capture.ensureTurnTrace({ ...identity, session_host: "orca" }, scope), {
      status: "rejected", reason_code: "unsupported_host",
    });
    assert.deepEqual(capture.ensureTurnTrace(identity, { kind: "project", id: "not a canonical scope" }), {
      status: "rejected", reason_code: "project_scope_unavailable",
    });
    assert.equal(f.store.list("trace", 20).length, 1);
  } finally { await f.close(); }
});

test("Host Trace rejects a supplied project that differs from the actual working directory", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const input = { cwd: f.projectRoot, session_host: "codex", session_id: "s", turn_id: "t", hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "c" };
    const wrongScope = { kind: "project" as const, id: "project:wrong" };
    assert.equal(capture.ensureTurnTrace(input, wrongScope).reason_code, "project_scope_unavailable");
    assert.equal(capture.captureTool(input, wrongScope).reason_code, "project_scope_unavailable");
    assert.equal(f.store.list("trace", 10).length, 0);
  } finally { await f.close(); }
});

test("Codex Hook actions persist ordered content-free Trace events and deduplicate redelivery", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { session_host: "codex", cwd: f.projectRoot, session_id: "session-7", turn_id: "turn-3" };
    const privateValues = [
      "raw shell argument --token {{SECRET_abcd1234}}",
      "patch body for {{CUSTOMER_42}}",
      "edit text {{SECRET_wxyz9876}}",
      "write body {{CUSTOMER_99}}",
      "tool output {{SECRET_qwer5678}}",
    ];
    const calls = [
      { tool_name: "Bash", tool_use_id: "call-bash", tool_input: { command: privateValues[0] }, tool_response: privateValues[4] },
      { tool_name: "apply_patch", tool_use_id: "call-patch", tool_input: { patch: privateValues[1] }, tool_response: { success: true, body: privateValues[4] } },
      { tool_name: "Edit", tool_use_id: "call-edit", tool_input: { file_path: "src/example.ts", new_string: privateValues[2] }, tool_response: privateValues[4] },
      { tool_name: "Write", tool_use_id: "call-write", tool_input: { file_path: "src/example.ts", content: privateValues[3] }, tool_response: { exit_code: 0 } },
    ];
    const captures = [];
    for (const call of calls) {
      const result = await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", ...call });
      captures.push(result.trace_capture as Record<string, unknown>);
    }
    const duplicate = await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", ...calls[0] });
    assert.equal(captures.every((capture) => capture.status === "captured"), true);
    assert.equal((duplicate.trace_capture as Record<string, unknown>).idempotent, true);
    assert.equal((duplicate.trace_capture as Record<string, unknown>).event_ref, captures[0]!.event_ref);
    const conflictingDelivery = bridge.traceCapture.captureTool(await verifiedCodexCommand(f, base, "call-bash"), codexProjectScope(f.projectRoot));
    assert.deepEqual(conflictingDelivery, { status: "rejected", reason_code: "event_identity_conflict" });

    const traceId = String(captures[0]!.trace_id);
    const taskId = String(captures[0]!.task_id);
    assert.equal(captures.every((capture) => capture.trace_id === traceId && capture.task_id === taskId), true);
    const trace = f.service.traceGet({ trace_id: traceId });
    const events = trace.events as Record<string, unknown>[];
    assert.deepEqual(events.map((event) => event.operation_id), [
      "codex_tool_bash", "codex_tool_apply_patch", "codex_tool_edit", "codex_tool_write",
    ]);
    assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4]);
    assert.deepEqual(events.map((event) => event.status), ["unknown", "unknown", "unknown", "unknown"]);
    assert(events.every((event) => event.error_class === "host_result_not_semantic"));
    assert.deepEqual((events[0]!.action_contract as Record<string, unknown>), {
      kind: "host_tool_operation", tool_category: "script", action: "execute",
    });
    assert.deepEqual((events[1]!.action_contract as Record<string, unknown>), {
      kind: "host_tool_operation", tool_category: "file_edit", action: "patch",
    });
    assert.equal((trace.trace as Record<string, unknown>).host, "codex");
    assert.deepEqual((trace.trace as Record<string, unknown>).project_scope, codexProjectScope(f.projectRoot));
    assert.equal((trace.trace as Record<string, unknown>).session_id, "session-7");
    assert.equal((trace.trace as Record<string, unknown>).turn_id, "turn-3");
    assert.equal((trace.trace as Record<string, unknown>).status, "running");
    assert.deepEqual((f.service.traceQuery({ task_id: taskId }).events as Record<string, unknown>[]).map((event) => event.sequence), [1, 2, 3, 4]);
    const persisted = JSON.stringify({ trace: trace.trace, events });
    for (const value of privateValues) assert.equal(persisted.includes(value), false);
    assert(events.every((event) => typeof event.input_refs === "object" && String(event.summary).includes("Codex")));
    const eventRef = String(captures[0]!.event_ref);
    const stored = f.store.find("trace_event", eventRef)!;
    f.store.save("trace_event", eventRef, { ...stored, input_refs: null });
    assert.deepEqual(bridge.traceCapture.captureTool({ ...base, hook_event_name: "PostToolUse", ...calls[0] },
      codexProjectScope(f.projectRoot)), {
      status: "rejected", reason_code: "event_identity_conflict",
    });
  } finally { await f.close(); }
});

test("Codex Host MCP operations retain only the tool name and content-free result class", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { session_host: "codex", cwd: f.projectRoot, session_id: "mcp-session", turn_id: "mcp-turn" };
    const privateInput = "browser URL https://internal.example/customer/42?token={{SECRET_abcd1234}}";
    const privateOutput = "page text {{CUSTOMER_42}} {{SECRET_wxyz9876}}";
    const first = await bridge.handle("context", { ...base, hook_event_name: "PostToolUse",
      tool_name: "mcp__browser__navigate", tool_use_id: "mcp-call-1",
      tool_input: { url: privateInput }, tool_response: { content: privateOutput, isError: false } });
    const duplicate = await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse",
      tool_name: "mcp__browser__navigate", tool_use_id: "mcp-call-1",
      tool_input: { url: privateInput }, tool_response: { content: privateOutput, isError: false } });
    const conflict = await bridge.handle("context", { ...base, hook_event_name: "PostToolUse",
      tool_name: "mcp__browser__click", tool_use_id: "mcp-call-1",
      tool_input: { selector: privateInput }, tool_response: { content: privateOutput, isError: false } });

    const capture = first.trace_capture as Record<string, unknown>;
    assert.equal(capture.status, "captured");
    assert.equal(capture.call_result, "unknown");
    assert.equal((duplicate.trace_capture as Record<string, unknown>).idempotent, true);
    assert.deepEqual(conflict.trace_capture, { status: "rejected", reason_code: "event_identity_conflict" });
    const trace = f.service.traceGet({ trace_id: capture.trace_id as string });
    const events = trace.events as Record<string, unknown>[];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.operation_id, "codex_tool_mcp");
    assert.deepEqual(events[0]?.action_contract, {
      kind: "host_tool_operation", tool_category: "api_mcp", action: "invoke", tool_name: "mcp__browser__navigate",
    });
    assert.equal(events[0]?.status, "unknown");
    const persisted = JSON.stringify(trace);
    assert.equal(persisted.includes(privateInput), false);
    assert.equal(persisted.includes(privateOutput), false);
    assert.equal(persisted.includes("customer/42"), false);
    assert.equal(persisted.includes("CUSTOMER_42"), false);
    assert.equal(persisted.includes("SECRET_abcd1234"), false);
    assert.equal(persisted.includes("SECRET_wxyz9876"), false);
    assert.equal(persisted.includes("mcp__browser__navigate"), true);
  } finally { await f.close(); }
});

test("Codex Hook CLI persists Host tool events through the public process entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-codex-hook-cli-trace-"));
  const projectRoot = join(root, "project"), dataRoot = join(root, "data"), hostHome = join(root, "codex-home");
  let runtime: Awaited<ReturnType<typeof openCapabilityService>> | undefined;
  let supervisor: LocalSupervisor | undefined;
  try {
    await mkdir(projectRoot, { recursive: true });
    await mkdir(hostHome, { recursive: true });
    const privateCommand = "echo {{SECRET_cli12345}}";
    const privateOutput = "output {{CUSTOMER_cli67890}}";
    const input = { hook_event_name: "PostToolUse", session_id: "cli-session", turn_id: "cli-turn", tool_use_id: "cli-call",
      cwd: projectRoot, tool_name: "Bash", tool_input: { command: privateCommand }, tool_response: privateOutput };
    runtime = await openCapabilityService("context", { ...process.env, CRAFT_DATA_DIR: dataRoot, CRAFT_STORAGE_OWNER: "context" });
    supervisor = new LocalSupervisor(new CraftService(runtime.store), runtime.store.paths);
    await supervisor.start();
    const run = async () => {
      const child = promisify(execFile)(process.execPath, ["--experimental-strip-types",
      join(process.cwd(), "bin/craft-codex-hook.ts"), "--member", "context"], {
      cwd: process.cwd(), env: { ...process.env, CODEX_HOME: hostHome, CRAFT_DATA_DIR: dataRoot, CRAFT_STORAGE_OWNER: "context" },
      encoding: "utf8",
    });
      child.child.stdin!.end(JSON.stringify(input));
      return JSON.parse((await child).stdout) as Record<string, unknown>;
    };
    const first = await run();
    const duplicate = await run();
    assert.deepEqual(first, {});
    assert.deepEqual(duplicate, {});
    await supervisor.close(); supervisor = undefined;
    runtime.close();
    runtime = await openCapabilityService("context", { ...process.env, CRAFT_DATA_DIR: dataRoot, CRAFT_STORAGE_OWNER: "context" });
    const traceId = `codex_host_trace_${stableDigest({ host: "codex", project_scope: codexProjectScope(projectRoot)!, session_id: "cli-session", turn_id: "cli-turn" }).slice(-32)}`;
    const trace = runtime.service.traceGet({ trace_id: traceId });
    const events = trace.events as Record<string, unknown>[];
    assert.equal(events.length, 1);
    assert.equal(events[0]!.status, "unknown");
    assert.equal(events[0]!.error_class, "host_result_not_semantic");
    assert.equal(events[0]!.tool_response, undefined);
    assert.equal(events[0]!.action_contract && typeof events[0]!.action_contract, "object");
    const persisted = JSON.stringify(trace);
    assert.equal(persisted.includes(privateCommand), false);
    assert.equal(persisted.includes(privateOutput), false);
    const diagnosticDirectory = join(dataRoot, "trace", "hook-runtime", "v1");
    const diagnostics = (await Promise.all((await readdir(diagnosticDirectory)).map(file =>
      readFile(join(diagnosticDirectory, file), "utf8")))).join("\n");
    assert.equal(diagnostics.includes(privateCommand), false);
    assert.equal(diagnostics.includes(privateOutput), false);
  } finally { await supervisor?.close(); runtime?.close(); await rm(root, { recursive: true, force: true }); }
});

test("Codex Host Trace fails closed for missing identity and unknown event formats", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const tool = { hook_event_name: "PostToolUse", session_host: "codex", cwd: f.projectRoot,
      tool_name: "Bash", tool_input: { command: "safe" }, tool_response: { exit_code: 0 } };
    assert.deepEqual(await bridge.handle("context", { ...tool, tool_use_id: "call-1", session_id: "session-without-turn" }), {
      trace_capture: { status: "rejected", reason_code: "missing_task_identity" },
    });
    assert.deepEqual(await bridge.handle("context", { ...tool, tool_use_id: "call-invalid-session", session_id: "session with spaces", turn_id: "turn-1" }), {
      trace_capture: { status: "rejected", reason_code: "missing_task_identity" },
    });
    assert.deepEqual(await bridge.handle("context", { ...tool, session_id: "session-no-project", turn_id: "turn-1", tool_use_id: "call-no-project", cwd: undefined }), {
      trace_capture: { status: "rejected", reason_code: "project_scope_unavailable" },
    });
    assert.deepEqual(await bridge.handle("context", { ...tool, session_id: "session-1", turn_id: "turn-1" }), {
      trace_capture: { status: "rejected", reason_code: "missing_tool_call_reference" },
    });
    assert.deepEqual(await bridge.handle("context", { ...tool, session_id: "session-1", turn_id: "turn-1", tool_use_id: "call-2", tool_name: "Browser" }), {
      trace_capture: { status: "rejected", reason_code: "unsupported_tool_category" },
    });
    assert.deepEqual(await bridge.handle("context", { ...tool, session_id: "session-1", turn_id: "turn-1", tool_use_id: "call-3",
      tool_name: undefined, toolName: "Bash" }), {
      trace_capture: { status: "rejected", reason_code: "unsupported_tool_category" },
    });
    assert.deepEqual(await bridge.handle("context", { ...tool, session_host: "orca", session_id: "session-1",
      turn_id: "turn-1", tool_use_id: "call-orca", tool_name: "UnregisteredTool" }), {});
    const capture = new CodexHostTraceCapture(f.service);
    assert.deepEqual(capture.captureTool({ ...tool, session_host: "orca", session_id: "session-1",
      turn_id: "turn-1", tool_use_id: "call-orca" }, codexProjectScope(f.projectRoot)), {
      status: "rejected", reason_code: "unsupported_host",
    });
    assert.deepEqual(capture.captureTool({ ...tool, session_id: "session-1", turn_id: "turn-1",
      tool_use_id: "call-event", hook_event_name: "PreToolUse" }, codexProjectScope(f.projectRoot)), {
      status: "rejected", reason_code: "unsupported_host_event",
    });
    assert.deepEqual(capture.captureTool({ ...tool, session_id: "session-1", turn_id: "bad turn",
      tool_use_id: "call-invalid-turn" }, codexProjectScope(f.projectRoot)), {
      status: "rejected", reason_code: "missing_task_identity",
    });
    assert.deepEqual(capture.captureTool({ ...tool, session_id: "session-1", turn_id: "turn-1",
      tool_use_id: "call invalid", tool_name: "Bash" }, codexProjectScope(f.projectRoot)), {
      status: "rejected", reason_code: "missing_tool_call_reference",
    });
    assert.deepEqual(capture.captureTool({ ...tool, session_id: "session-1", turn_id: "turn-1",
      tool_use_id: "call-invalid-scope" }, { kind: "project", id: "not a canonical scope" }), {
      status: "rejected", reason_code: "project_scope_unavailable",
    });
    assert.throws(() => f.service.traceStart({ trace_id: "trace_invalid_project_scope", task_id: "task-invalid-scope",
      project_scope: { kind: "global", id: "global" } }), /project_scope kind must be project/u);
    assert.equal(f.store.list("trace", 20).length, 0);
  } finally { await f.close(); }
});

test("Codex tool success stays separate from accepted task terminal verification", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const identity = { session_host: "codex", cwd: f.projectRoot, session_id: "session-8", turn_id: "turn-4" };
    const tool = await bridge.handle("context", { ...identity, hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_use_id: "call-bash", tool_input: { command: "run verification" }, tool_response: { exit_code: 0 } });
    const traceId = String((tool.trace_capture as Record<string, unknown>).trace_id);
    const stop = await bridge.handle("context", { ...identity, hook_event_name: "Stop" });
    assert.equal(stop.trace_capture !== undefined, true, JSON.stringify(stop));
    const trace = f.service.traceGet({ trace_id: traceId });
    const events = trace.events as Record<string, unknown>[];
    assert.deepEqual(events.map((event) => event.event_kind), ["host.tool.completed", "task.terminal_verification.unavailable"]);
    assert.equal(events[0]!.status, "unknown");
    assert.equal(events[0]!.error_class, "host_result_not_semantic");
    assert.equal(events[1]!.status, "unknown");
    assert.equal(events[1]!.error_class, "accepted_terminal_verification_unavailable");
    assert.equal((trace.trace as Record<string, unknown>).status, "running");
    const duplicateStop = await bridge.handle("context", { ...identity, hook_event_name: "Stop" });
    assert.equal((duplicateStop.trace_capture as Record<string, unknown>).idempotent, true);
    assert.equal((f.service.traceGet({ trace_id: traceId }).events as Record<string, unknown>[]).length, 2);
  } finally { await f.close(); }
});

test("Codex Stop records an accepted terminal observation separately from tool events", async () => {
  const f = await fixture();
  try {
    const sourceRoot = join(f.projectRoot, "src");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "feature.ts"), "export const feature = false;\n");
    const bridge = new CodexHookBridge(f.service);
    const identity = { session_host: "codex", cwd: f.projectRoot, session_id: "session-9", turn_id: "turn-5" };
    const scope = codexProjectScope(f.projectRoot)!;
    f.service.scopeAliasBind({ scope_kind: "project", scope_id: scope.id, alias_kind: "path", alias: f.projectRoot });
    await bridge.handle("experience", { ...identity, hook_event_name: "UserPromptSubmit", prompt: "Update the feature and verify it." });
    await bridge.handle("experience", { ...identity, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "call-edit",
      tool_input: { file_path: "src/feature.ts" }, tool_response: "Updated." });
    const verification = await verifiedCodexCommand(f, identity, "call-verify");
    assert.deepEqual(verification.tool_response, { exit_code: 0 });
    await bridge.handle("experience", verification);
    assert.equal((await bridge.journal.find(identity, undefined, scope))?.verification_outcome, "passed");
    const toolTraceId = String((f.store.list("trace_event", 20, event => event.operation_id === "codex_tool_edit")[0] as Record<string, unknown>).trace_id);
    const stop = await bridge.handle("experience", { ...identity, hook_event_name: "Stop" });
    assert.equal((stop.trace_capture as Record<string, unknown>).status, "verified", JSON.stringify(stop));
    const trace = f.service.traceGet({ trace_id: toolTraceId });
    const events = trace.events as Record<string, unknown>[];
    assert.deepEqual(events.map(event => event.event_kind), ["host.tool.completed", "host.tool.completed", "task.terminal_verification", "trace.finalized"]);
    assert.deepEqual(events.slice(0, 2).map(event => event.status), ["unknown", "succeeded"]);
    assert.equal(events[2]!.status, "passed");
    assert.equal(events[2]!.trust, "verified");
    assert.equal((trace.trace as Record<string, unknown>).status, "completed");
    const lateTool = await bridge.handle("experience", { ...identity, hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_use_id: "call-after-terminal", tool_input: { command: "safe" }, tool_response: "output" });
    assert.deepEqual(lateTool.trace_capture, { status: "rejected", reason_code: "trace_terminal" });
    const repeatedStop = await bridge.handle("experience", { ...identity, hook_event_name: "Stop" });
    assert.equal((repeatedStop.trace_capture as Record<string, unknown>).idempotent, true);
    assert.equal((f.service.traceGet({ trace_id: toolTraceId }).events as Record<string, unknown>[]).length, 4);
  } finally { await f.close(); }
});

test("Codex terminal verification rejects unsupported identity and does not invent outcomes", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const scope = codexProjectScope(f.projectRoot)!;
    const stop = (session_id: string, turn_id: string) => ({
      session_host: "codex", hook_event_name: "Stop", session_id, turn_id,
    });
    assert.deepEqual(capture.recordTerminalVerification({ ...stop("s", "t"), session_host: "orca" }, scope, null), {
      status: "rejected", reason_code: "unsupported_host",
    });
    assert.deepEqual(capture.recordTerminalVerification({ ...stop("s", "t"), hook_event_name: "SessionEnd" }, scope, null), {
      status: "rejected", reason_code: "unsupported_host_event",
    });
    assert.deepEqual(capture.recordTerminalVerification(stop("s", "t"), null, null), {
      status: "rejected", reason_code: "project_scope_unavailable",
    });
    assert.deepEqual(capture.recordTerminalVerification({ ...stop("s", ""), turn_id: undefined }, scope, null), {
      status: "rejected", reason_code: "missing_task_identity",
    });
    assert.deepEqual(capture.recordTerminalVerification(stop("no-trace", "no-trace-turn"), scope, null), {
      status: "skipped", reason_code: "trace_not_found",
    });

    const identity = { session_host: "codex", hook_event_name: "PostToolUse", tool_name: "Bash",
      cwd: f.projectRoot, session_id: "terminal-unavailable", turn_id: "terminal-unavailable-turn", tool_use_id: "terminal-call" };
    const started = capture.captureTool(identity, scope);
    const traceId = String(started.trace_id);
    const otherRoot = join(f.root, "other-project");
    await mkdir(otherRoot);
    const otherScope = codexProjectScope(otherRoot)!;
    f.service.scopeIdentityResolveProject({ project_root: otherRoot });
    const otherProject = capture.captureTool({ ...identity, cwd: otherRoot, tool_use_id: "other-project-call" },
      otherScope);
    assert.notEqual(otherProject.trace_id, traceId);
    assert.notEqual(otherProject.task_id, started.task_id);
    const sameToolOtherProject = capture.captureTool({ ...identity, cwd: otherRoot }, otherScope);
    assert.notEqual(sameToolOtherProject.event_ref, started.event_ref);
    const savedTrace = f.store.find("trace", traceId)!;
    f.store.save("trace", traceId, { ...savedTrace, project_scope: { kind: "project", id: "project:other" } });
    assert.deepEqual(capture.recordTerminalVerification(stop("terminal-unavailable", "terminal-unavailable-turn"), scope, null), {
      status: "rejected", reason_code: "trace_identity_conflict",
    });
    f.store.save("trace", traceId, savedTrace);
    const unavailable = capture.recordTerminalVerification(stop("terminal-unavailable", "terminal-unavailable-turn"), scope, null);
    assert.equal(unavailable.status, "unverified");
    assert.equal(unavailable.reason_code, "accepted_terminal_verification_unavailable");
    f.service.traceFinalize({ trace_id: traceId, status: "completed", summary: "Fixture finalization" });
    const repeated = capture.recordTerminalVerification(stop("terminal-unavailable", "terminal-unavailable-turn"), scope, null);
    assert.equal(repeated.status, "unverified");
    assert.equal(repeated.idempotent, true);
    assert.equal((f.service.traceGet({ trace_id: traceId }).events as Record<string, unknown>[]).filter(event =>
      event.event_kind === "task.terminal_verification.unavailable").length, 1);
  } finally { await f.close(); }
});

test("Codex terminal verification recovers exact accepted references and fails closed on malformed results", async () => {
  const f = await fixture();
  try {
    const capture = new CodexHostTraceCapture(f.service);
    const scope = codexProjectScope(f.projectRoot)!;
    const makeTrace = (session_id: string, turn_id: string) => {
      const started = capture.captureTool({ session_host: "codex", hook_event_name: "PostToolUse", tool_name: "Bash",
        session_id, turn_id, tool_use_id: `${session_id}-call`, tool_response: "result" }, scope);
      return String(started.trace_id);
    };
    const stop = (session_id: string, turn_id: string) => ({
      session_host: "codex", hook_event_name: "Stop", session_id, turn_id,
    });
    const failedCommand = await verifiedCodexCommand(f, { session_host: "codex", cwd: f.projectRoot,
      session_id: "tool-failed", turn_id: "tool-failed-turn" }, "tool-failed-call", 1);
    const failedCall = capture.captureTool(failedCommand, scope);
    assert.equal(failedCall.call_result, "failed");
    assert.equal(failedCall.reason_code, undefined);
    const malformedCommand = await verifiedCodexCommand(f, { session_host: "codex", cwd: f.projectRoot,
      session_id: "tool-malformed", turn_id: "tool-malformed-turn" }, "tool-malformed-call");
    malformedCommand.tool_response = { exit_code: Number.NaN };
    assert.equal(capture.captureTool(malformedCommand, scope).call_result, "unknown");

    const failedTraceId = makeTrace("terminal-failed", "terminal-failed-turn");
    const failed = capture.recordTerminalVerification(stop("terminal-failed", "terminal-failed-turn"), scope,
      { observation: { id: "observation-failed", outcome: "failed" } });
    assert.equal(failed.status, "verified");
    assert.equal(failed.outcome, "failed");
    assert.equal((f.service.traceGet({ trace_id: failedTraceId }).trace as Record<string, unknown>).status, "failed");
    assert.equal(capture.recordTerminalVerification(stop("terminal-failed", "terminal-failed-turn"), scope,
      { observation: { id: "observation-failed", outcome: "failed" } }).idempotent, true);

    const invalidTraceId = makeTrace("terminal-invalid-result", "terminal-invalid-result-turn");
    const invalid = capture.recordTerminalVerification(stop("terminal-invalid-result", "terminal-invalid-result-turn"), scope,
      { observation: { id: "raw observation reference", outcome: "passed" } });
    assert.equal(invalid.status, "unverified");
    assert.equal(JSON.stringify(f.service.traceGet({ trace_id: invalidTraceId })).includes("raw observation reference"), false);

    const recoveredTraceId = makeTrace("terminal-recover-event", "terminal-recover-event-turn");
    const recoveredObservationId = "observation-recovered";
    const recoveredEventRef = `codex_host_terminal_${stableDigest({ trace_id: recoveredTraceId,
      event_kind: "task.terminal_verification", observation_id: recoveredObservationId }).slice(-32)}`;
    f.service.traceAppend({ trace_id: recoveredTraceId, event_id: recoveredEventRef, event_kind: "task.terminal_verification",
      actor: "experience", source: "experience", trust: "verified", operation_id: "codex_task_terminal_verification",
      status: "failed", input_refs: [recoveredEventRef], output_refs: [recoveredObservationId], data: {},
      summary: "Accepted task terminal verification" });
    const recovered = capture.recordTerminalVerification(stop("terminal-recover-event", "terminal-recover-event-turn"), scope,
      { observation: { id: recoveredObservationId, outcome: "failed" } });
    assert.equal(recovered.status, "verified");
    assert.equal(recovered.idempotent, true);
    assert.equal((f.service.traceGet({ trace_id: recoveredTraceId }).trace as Record<string, unknown>).status, "failed");

    const recoveredPassTraceId = makeTrace("terminal-recover-pass", "terminal-recover-pass-turn");
    const recoveredPassId = "observation-recovered-pass";
    const recoveredPassRef = `codex_host_terminal_${stableDigest({ trace_id: recoveredPassTraceId,
      event_kind: "task.terminal_verification", observation_id: recoveredPassId }).slice(-32)}`;
    f.service.traceAppend({ trace_id: recoveredPassTraceId, event_id: recoveredPassRef, event_kind: "task.terminal_verification",
      actor: "experience", source: "experience", trust: "verified", operation_id: "codex_task_terminal_verification",
      status: "passed", input_refs: [recoveredPassRef], output_refs: [recoveredPassId], data: {},
      summary: "Accepted task terminal verification" });
    const recoveredPass = capture.recordTerminalVerification(stop("terminal-recover-pass", "terminal-recover-pass-turn"), scope,
      { observation: { id: recoveredPassId, outcome: "passed" } });
    assert.equal(recoveredPass.status, "verified");
    assert.equal(recoveredPass.idempotent, true);
    assert.equal((f.service.traceGet({ trace_id: recoveredPassTraceId }).trace as Record<string, unknown>).status, "completed");

    const conflictTraceId = makeTrace("terminal-conflict-event", "terminal-conflict-event-turn");
    const conflictObservationId = "observation-conflict";
    const conflictRef = `codex_host_terminal_${stableDigest({ trace_id: conflictTraceId,
      event_kind: "task.terminal_verification", observation_id: conflictObservationId }).slice(-32)}`;
    f.service.traceAppend({ trace_id: conflictTraceId, event_id: conflictRef, event_kind: "task.terminal_verification",
      actor: "experience", source: "experience", trust: "verified", operation_id: "codex_task_terminal_verification",
      status: "failed", input_refs: [conflictRef], output_refs: [conflictObservationId], data: {},
      summary: "Accepted task terminal verification" });
    assert.deepEqual(capture.recordTerminalVerification(stop("terminal-conflict-event", "terminal-conflict-event-turn"), scope,
      { observation: { id: conflictObservationId, outcome: "passed" } }), {
      status: "rejected", reason_code: "event_identity_conflict",
    });

    const finalizedTraceId = makeTrace("terminal-no-event", "terminal-no-event-turn");
    f.service.traceFinalize({ trace_id: finalizedTraceId, status: "failed", summary: "Fixture finalization" });
    assert.deepEqual(capture.recordTerminalVerification(stop("terminal-no-event", "terminal-no-event-turn"), scope, null), {
      status: "rejected", reason_code: "trace_terminal",
    });

    const terminalConflictTraceId = makeTrace("terminal-invalid-event", "terminal-invalid-event-turn");
    f.service.traceAppend({ trace_id: terminalConflictTraceId, event_id: "fixture-terminal-event",
      event_kind: "task.terminal_verification.unavailable", actor: "experience", source: "experience",
      trust: "verified", operation_id: "codex_task_terminal_verification", status: "unknown", data: {},
      summary: "Fixture terminal event" });
    f.service.traceFinalize({ trace_id: terminalConflictTraceId, status: "completed", summary: "Fixture finalization" });
    assert.deepEqual(capture.recordTerminalVerification(stop("terminal-invalid-event", "terminal-invalid-event-turn"), scope, null), {
      status: "rejected", reason_code: "terminal_event_identity_conflict",
    });
  } finally { await f.close(); }
});

test("Codex Host capability matrix marks only configured tools as unverified", () => {
  assert.deepEqual(codexHostTraceCapabilities(), [
    { host: "codex", tool_category: "script", tools: ["Bash"], status: "configured_unverified", reason_code: "host_runtime_receipt_pending" },
    { host: "codex", tool_category: "file_edit", tools: ["apply_patch"], matcher_aliases: ["Edit", "Write"], status: "configured_unverified", reason_code: "host_runtime_receipt_pending" },
    { host: "codex", tool_category: "browser", tools: [], status: "unsupported", reason_code: "hosted_tools_not_in_local_hook_path" },
    { host: "codex", tool_category: "api_mcp", tools: [],
      tool_patterns: ["^mcp__[A-Za-z0-9_.-]{1,64}__[A-Za-z0-9_.-]{1,96}$"],
      status: "configured_unverified", reason_code: "host_runtime_receipt_pending" },
    { host: "codex", tool_category: "recovery_linkage", tools: [], status: "unsupported", reason_code: "native_post_tool_use_has_no_recovery_relation" },
  ]);
});

test("Trace task queries sort each Trace by its sequence and keep Traces grouped", async () => {
  const f = await fixture();
  try {
    for (const trace_id of ["trace-z", "trace-a"]) {
      f.service.traceStart({ trace_id, task_id: "shared-task" });
      f.service.traceAppend({ trace_id, event_kind: "host.tool.completed", actor: "host", source: "codex",
        trust: "observed", operation_id: `${trace_id}-first`, data: {} });
      f.service.traceAppend({ trace_id, event_kind: "host.tool.completed", actor: "host", source: "codex",
        trust: "observed", operation_id: `${trace_id}-second`, data: {} });
    }
    const events = f.service.traceQuery({ task_id: "shared-task" }).events as Record<string, unknown>[];
    assert.deepEqual(events.map(event => [event.trace_id, event.sequence]), [
      ["trace-a", 1], ["trace-a", 2], ["trace-z", 1], ["trace-z", 2],
    ]);
  } finally { await f.close(); }
});
