import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { enqueueToolTraceRetry, hasPendingToolTraceRetry, listDueStopIntents, processExactToolTraceRetry, processToolTraceRetry, processToolTraceRetryBatch, retireInactiveToolRetries, toolTraceRetryQueueStats, withToolTraceBarrier, writeStopIntent, withStopIntent } from "../core/interfaces/codex-tool-trace-retry.ts";

test("tool retry is bounded, project scoped and idempotent without recording tool content", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-tool-retry-"));
  const scope = `project:${"a".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Bash", tool_input: { command: "secret-command" }, tool_response: "secret-output" };
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1, 0).status, "queued");
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), true);
    assert.deepEqual(withToolTraceBarrier(root, scope, "session", "turn", () => { throw new Error("must not finalize"); }), { pending: true });
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "other-turn"), false);
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1).status, "already_queued");
    assert.equal(enqueueToolTraceRetry(root, scope, { ...input, tool_name: "Edit" }, 1).status, "identity_conflict");
    assert.equal(enqueueToolTraceRetry(root, scope, { ...input, tool_use_id: "other" }, 1).status, "queue_full");
    let replay: Record<string, unknown> | undefined;
    assert.equal(processToolTraceRetry(root, scope, (event) => { replay = event; return { status: "captured" }; }).status, "replayed_degraded_unknown");
    assert.equal(replay?.tool_response, undefined);
    assert.equal(replay?.tool_input, undefined);
    assert.equal(processToolTraceRetry(root, scope, () => { throw new Error("unexpected"); }).status, "idle");
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), false);
    assert.deepEqual(withToolTraceBarrier(root, scope, "session", "turn", () => "finalized"), { pending: false, value: "finalized" });
    assert.equal(processToolTraceRetry(root, `project:${"b".repeat(64)}`, () => { throw new Error("unexpected"); }).status, "idle");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("queue statistics expose bounded content-free backlog details", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-stats-")), scope = `project:${"b".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  try {
    assert.deepEqual(toolTraceRetryQueueStats(root, scope, 10_000), { status: "available", pending: 0, due: 0, oldest_age_ms: 0, max_attempts: 0, next_due_at: null });
    assert.equal(enqueueToolTraceRetry(root, scope, input, 10, 0).status, "queued");
    const now = Date.now() + 10_000;
    const stats = toolTraceRetryQueueStats(root, scope, now);
    assert.equal(stats.pending, 1);
    assert.equal(stats.due, 1);
    assert.ok(Number(stats.oldest_age_ms) >= 9_000 && Number(stats.oldest_age_ms) <= 11_000);
    assert.equal(JSON.stringify(stats).includes("session"), false);
    assert.equal(JSON.stringify(stats).includes("tool"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("bounded retry batches drain due events and leave later work queued", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-batch-")), scope = `project:${"c".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_name: "Edit" };
  try {
    for (const tool_use_id of ["one", "two", "three"]) assert.equal(enqueueToolTraceRetry(root, scope, { ...input, tool_use_id }, 4, 0).status, "queued");
    const processed: string[] = [];
    assert.deepEqual(processToolTraceRetryBatch(root, scope, event => { processed.push(String(event.tool_use_id)); return { status: "captured" }; }, 2), { status: "processed", processed: 2 });
    assert.deepEqual(processed, ["one", "two"]);
    assert.equal(toolTraceRetryQueueStats(root, scope).pending, 1);
    assert.deepEqual(processToolTraceRetryBatch(root, scope, () => ({ status: "captured" }), 0), { status: "idle", processed: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a nested retry batch cannot consume the same queue concurrently", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-batch-lock-")), scope = `project:${"d".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_name: "Edit" };
  try {
    for (const tool_use_id of ["one", "two"]) assert.equal(enqueueToolTraceRetry(root, scope, { ...input, tool_use_id }, 4, 0).status, "queued");
    let nested: Record<string, unknown> | undefined;
    const outer = processToolTraceRetryBatch(root, scope, () => {
      nested = processToolTraceRetryBatch(root, scope, () => ({ status: "captured" }), 2);
      return { status: "captured" };
    }, 1);
    assert.deepEqual(outer, { status: "processed", processed: 1 });
    assert.deepEqual(nested, { status: "busy", processed: 0 });
    assert.equal(toolTraceRetryQueueStats(root, scope).pending, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an exact capture preserves its retry when a project write fence is busy", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-write-busy-")), scope = `project:${"e".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "one", tool_name: "Edit" };
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 4, 0).status, "queued");
    const result = processExactToolTraceRetry(root, scope, input, () => {
      throw Object.assign(new Error("write fence busy", { cause: Object.assign(new Error("database is locked"), { errcode: 5 }) }), { code: "ERR_SQLITE_ERROR" });
    });
    assert.deepEqual(result, { status: "waiting", reason_code: "capture_unavailable", attempts: 1 });
    assert.equal(toolTraceRetryQueueStats(root, scope).pending, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("enqueue retries extended SQLITE_BUSY but propagates non-busy storage failures", t => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-sqlite-errors-")), scope = `project:${"2".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  try {
    t.mock.method(performance, "now", () => 100);
    const original = DatabaseSync.prototype.exec;
    let fault: number | null = 261;
    t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE" && fault !== null) {
        const errcode = fault; fault = null;
        throw Object.assign(new Error("injected sqlite error"), { code: "ERR_SQLITE_ERROR", errcode });
      }
      return original.call(this, sql);
    });
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    fault = 6;
    assert.throws(() => enqueueToolTraceRetry(root, scope, { ...input, tool_use_id: "other" }, 1024, 0), /injected sqlite error/u);
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "replayed_degraded_unknown");
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "idle");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a busy transaction retries on the same connection within its original budget", t => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-reuse-")), scope = `project:${"2".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  try {
    t.mock.method(performance, "now", () => 100);
    const original = DatabaseSync.prototype.exec;
    const connections: DatabaseSync[] = [];
    t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") {
        connections.push(this);
        if (connections.length === 1) throw Object.assign(new Error("busy"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      }
      return original.call(this, sql);
    });
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    assert.equal(connections.length, 2);
    assert.equal(connections[0], connections[1]);
    assert.equal(hasPendingToolTraceRetry(root, scope, input.session_id, input.turn_id), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("busy inside a transaction or at commit rolls back before retrying", async t => {
  for (const point of ["insert", "commit"] as const) await t.test(point, t => {
    const root = mkdtempSync(join(tmpdir(), "craft-retry-transaction-busy-")), scope = `project:${"2".repeat(64)}`;
    const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
    try {
      t.mock.method(performance, "now", () => 100);
      const busy = () => Object.assign(new Error("injected transaction busy"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;
      let injected = false, rollbacks = 0;
      t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
        if (sql === "ROLLBACK") rollbacks++;
        if (point === "commit" && sql === "COMMIT" && !injected) { injected = true; throw busy(); }
        return exec.call(this, sql);
      });
      t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
        if (point === "insert" && sql.startsWith("INSERT INTO retry") && !injected) { injected = true; throw busy(); }
        return prepare.call(this, sql);
      });
      assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
      assert.equal(injected, true);
      assert.equal(rollbacks, 1);
      assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "replayed_degraded_unknown");
      assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "idle");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("a failed rollback discards the connection before retry", t => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-rollback-failure-")), scope = `project:${"2".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  try {
    t.mock.method(performance, "now", () => 100);
    const original = DatabaseSync.prototype.exec;
    const begins: DatabaseSync[] = [];
    let commitFailed = false, rollbackFailed = false;
    t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") begins.push(this);
      if (sql === "COMMIT" && !commitFailed) { commitFailed = true; throw Object.assign(new Error("busy commit"), { code: "ERR_SQLITE_ERROR", errcode: 5 }); }
      if (sql === "ROLLBACK" && !rollbackFailed) { rollbackFailed = true; throw new Error("rollback failed"); }
      return original.call(this, sql);
    });
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    assert.equal(rollbackFailed, true);
    assert.notEqual(begins[0], begins[1]);
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "replayed_degraded_unknown");
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "idle");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("enqueue returns an explicit retryable busy result when its 50 ms budget expires", t => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-expired-budget-")), scope = `project:${"1".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  try {
    let clock = 100, beginAttempts = 0;
    t.mock.method(performance, "now", () => clock);
    const original = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") {
        beginAttempts++; clock = 151;
        throw Object.assign(new Error("injected expired sqlite busy"), { code: "ERR_SQLITE_ERROR", errcode: 261 });
      }
      return original.call(this, sql);
    });
    assert.deepEqual(enqueueToolTraceRetry(root, scope, input, 1024, 0), {
      status: "busy", reason_code: "storage_busy", retryable: true, busy_timeout_ms: 50,
    });
    assert.equal(beginAttempts, 1);
    assert.equal(hasPendingToolTraceRetry(root, scope, input.session_id, input.turn_id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("temporary Stop intent is kept outside immutable asset records and removed only after reconciliation", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-stop-intent-")), scope = `project:${"9".repeat(64)}`;
  const intent = { id: "stop-id", session_id: "stop-session", turn_id: "stop-turn", trace_id: "trace-id", task_id: "task-id" };
  try {
    assert.equal(writeStopIntent(root, scope, intent).status, "queued");
    assert.equal(writeStopIntent(root, scope, intent).status, "already_queued");
    assert.equal(withStopIntent(root, scope, intent.id, () => ({ action: "keep", status: "waiting" })).status, "waiting");
    assert.equal(withStopIntent(root, scope, intent.id, () => ({ action: "remove", status: "reconciled" })).status, "reconciled");
    assert.equal(withStopIntent(root, scope, intent.id, () => { throw new Error("removed intent executed"); }).status, "not_found");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("another process preserves idempotency and rejects conflicts even when the queue is full", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-full-process-")), scope = `project:${"a".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1, 0).status, "queued");
    const code = `import {enqueueToolTraceRetry} from ${JSON.stringify(moduleUrl)};const input=${JSON.stringify(input)};console.log(JSON.stringify([enqueueToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},input,1,0),enqueueToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},{...input,tool_name:'Bash'},1,0),enqueueToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},{...input,tool_use_id:'other'},1,0)]));`;
    const results = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] })) as Array<{ status: string }>;
    assert.deepEqual(results.map(result => result.status), ["already_queued", "identity_conflict", "queue_full"]);
    let observed: unknown;
    assert.equal(processToolTraceRetry(root, scope, event => { observed = event.tool_name; return { status: "captured" }; }).status, "replayed_degraded_unknown");
    assert.equal(observed, "Edit");
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "idle");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a separate consumer retires a terminal event and unblocks its Stop intent", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-terminal-process-")), scope = `project:${"b".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "late", tool_name: "Edit" };
  const stop = { id: "stop", session_id: "session", turn_id: "turn", trace_id: "trace", task_id: "task" };
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    assert.equal(writeStopIntent(root, scope, stop).status, "queued");
    assert.equal(withStopIntent(root, scope, stop.id, (_event, pending) => ({ action: "keep", status: pending ? "blocked" : "ready" })).status, "blocked");
    const code = `import {processToolTraceRetry} from ${JSON.stringify(moduleUrl)};console.log(JSON.stringify(processToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},()=>({status:'rejected',reason_code:'trace_terminal'}))));`;
    const result = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] })) as Record<string, unknown>;
    assert.equal(result.status, "rejected");
    assert.equal(result.retry_disposition, "retired_terminal");
    assert.equal(withStopIntent(root, scope, stop.id, (_event, pending) => ({ action: pending ? "keep" : "remove", status: pending ? "blocked" : "ready" })).status, "ready");
    assert.equal(hasPendingToolTraceRetry(root, scope, input.session_id, input.turn_id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Stop reclaimed by another Host is rechecked under lock before cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-stop-reclaim-")), scope = `project:${"8".repeat(64)}`;
  const event = { id: "stop-id", session_id: "stop-session", turn_id: "stop-turn", trace_id: "trace-id", task_id: "task-id" };
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    assert.equal(writeStopIntent(root, scope, event, 0).status, "queued");
    const partition = createHash("sha256").update(scope.slice("project:".length)).digest("hex");
    const db = new DatabaseSync(join(root, "project", partition, "trace", "tool-retry", "queue.db"));
    try { db.exec("UPDATE stop_intent SET host_pid=0,recover_after=0"); } finally { db.close(); }
    assert.equal(listDueStopIntents(root, scope).length, 1);
    const code = `import {writeStopIntent} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(writeStopIntent(${JSON.stringify(root)},${JSON.stringify(scope)},${JSON.stringify(event)}))); setInterval(()=>{},1000);`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
    const [data] = await once(child.stdout!, "data"); assert.equal(JSON.parse(String(data)).status, "already_queued");
    assert.equal(withStopIntent(root, scope, event.id, () => { throw new Error("live Host was cleaned"); }, Date.now() + 120_001).status, "waiting_for_host");
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    assert.equal(withStopIntent(root, scope, event.id, () => ({ action: "remove", status: "cleaned" }), Date.now() + 120_001).status, "cleaned");
  } finally { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); }
});

test("inactive cleanup finds dead owners behind sixteen live owners", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-inactive-fair-")), scope = `project:${"6".repeat(64)}`;
  const event = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_name: "Edit" };
  try {
    for (let i = 0; i < 17; i++) assert.equal(enqueueToolTraceRetry(root, scope, { ...event, tool_use_id: `call-${String(i).padStart(2, "0")}` }, 1024, 0).status, "queued");
    const partition = createHash("sha256").update(scope.slice("project:".length)).digest("hex");
    const db = new DatabaseSync(join(root, "project", partition, "trace", "tool-retry", "queue.db"));
    try { db.prepare("UPDATE retry SET created_at=0,host_pid=CASE WHEN json_extract(event,'$.tool_use_id')='call-16' THEN 0 ELSE ? END").run(process.pid); } finally { db.close(); }
    assert.equal(retireInactiveToolRetries(root, scope).retired, 1);
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("terminal barrier returns explicit busy to a concurrent writer and closes the turn", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-tool-retry-")), scope = `project:${"d".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const child = `import {enqueueToolTraceRetry} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(enqueueToolTraceRetry(${JSON.stringify(root)}, ${JSON.stringify(scope)}, {session_host:"codex",hook_event_name:"PostToolUse",session_id:"s",turn_id:"t",tool_use_id:"call",tool_name:"Bash"})));`;
  try {
    const held = withToolTraceBarrier(root, scope, "s", "t", () => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] })));
    assert.equal(held.pending, false);
    assert.equal((held.value as { status: string }).status, "busy");
    const after = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] })) as { status: string };
    assert.equal(after.status, "trace_terminal");
    assert.equal(hasPendingToolTraceRetry(root, scope, "s", "t"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background process does not consume a live Host after lease expiry", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-tool-retry-")), scope = `project:${"e".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Bash" };
  const child = (offset: number) => `import {processToolTraceRetry} from ${JSON.stringify(moduleUrl)}; const original=Date.now; Date.now=()=>original()+${offset}; console.log(JSON.stringify(processToolTraceRetry(${JSON.stringify(root)}, ${JSON.stringify(scope)}, () => ({status:"captured"}))));`;
  const run = (offset: number) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child(offset)], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] })) as { status: string };
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input).status, "queued");
    assert.equal(run(0).status, "idle");
    assert.equal(run(6_000).status, "waiting");
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background recovers a queued event after its Host exits", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-tool-retry-")), scope = `project:${"f".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const code = `import {enqueueToolTraceRetry} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(enqueueToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},{session_host:"codex",hook_event_name:"PostToolUse",session_id:"s",turn_id:"t",tool_use_id:"call",tool_name:"Bash"},1024,1))); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [data] = await once(child.stdout!, "data");
    assert.equal(JSON.parse(String(data)).status, "queued");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).reason_code, "host_still_active");
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    await new Promise(resolve => setTimeout(resolve, 1_050));
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "replayed_degraded_unknown");
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); }
});

test("failed replay waits without starving newer queued events", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-tool-retry-")), scope = `project:${"c".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "a", tool_name: "Bash" };
  try {
    enqueueToolTraceRetry(root, scope, input, 1024, 0);
    enqueueToolTraceRetry(root, scope, { ...input, tool_use_id: "b" }, 1024, 0);
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "rejected", reason_code: "temporary_failure" })).status, "waiting");
    let actual: unknown;
    assert.equal(processToolTraceRetry(root, scope, event => { actual = event.tool_use_id; return { status: "captured" }; }).status, "replayed_degraded_unknown");
    assert.equal(actual, "b");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("terminal traces retire accepted events and reject writes after the barrier", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-terminal-")), scope = `project:${"c".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "late", tool_name: "Bash" };
  try {
    enqueueToolTraceRetry(root, scope, input, 1024, 0);
    const result = processToolTraceRetry(root, scope, () => ({ status: "rejected", reason_code: "trace_terminal" }));
    assert.equal(result.status, "rejected");
    assert.equal(result.reason_code, "trace_terminal");
    assert.equal(result.retry_disposition, "retired_terminal");
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), false);
    assert.deepEqual(withToolTraceBarrier(root, scope, "session", "turn", () => "closed"), { pending: false, value: "closed" });
    assert.equal(enqueueToolTraceRetry(root, scope, { ...input, tool_use_id: "later" }, 1024, 0).status, "trace_terminal");
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "rejected", reason_code: "trace_terminal" })).status, "idle");
    const partition = createHash("sha256").update(scope.slice(8)).digest("hex");
    const db = new DatabaseSync(join(root, "project", partition, "trace", "tool-retry", "queue.db"));
    try {
      assert.equal(db.prepare("SELECT count FROM retirement WHERE reason='terminal_already_closed'").get()?.count, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM terminal_retirement").get()?.n, 1);
      const diagnostic = db.prepare("SELECT session_digest,turn_digest,event_digest FROM terminal_retirement WHERE id=1").get();
      assert.equal(diagnostic?.session_digest, createHash("sha256").update("session").digest("hex"));
      assert.equal(diagnostic?.turn_digest, createHash("sha256").update("turn").digest("hex"));
      assert.equal(diagnostic?.event_digest, createHash("sha256").update("late").digest("hex"));
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a slow trace capture does not block another tool enqueue while terminal remains blocked", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-slow-capture-")), scope = `project:${"5".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "first", tool_name: "Edit" };
  let child: ReturnType<typeof spawn> | undefined;
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    const code = `import {processToolTraceRetry} from ${JSON.stringify(moduleUrl)}; const out=processToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},()=>{process.stdout.write('capture-started\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,800);return {status:'captured'}});console.log(JSON.stringify(out));`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    const [chunk] = await once(child.stdout!, "data");
    assert.match(String(chunk), /capture-started/u);
    assert.deepEqual(processExactToolTraceRetry(root, scope, input, () => { throw new Error("must not capture concurrently"); }),
      { status: "waiting", reason_code: "capture_in_progress" });
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), true);
    assert.equal(enqueueToolTraceRetry(root, scope, { ...input, tool_use_id: "second" }, 1024, 0).status, "queued");
    assert.equal(withToolTraceBarrier(root, scope, "session", "turn", () => "bad").pending, true);
    const [exit] = await once(child, "exit");
    assert.equal(exit, 0);
    const replayed: string[] = [];
    assert.equal(processToolTraceRetry(root, scope, event => { replayed.push(String(event.tool_use_id)); return { status: "captured" }; }).status, "replayed_degraded_unknown");
    assert.deepEqual(replayed, ["second"]);
  } finally { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); }
});

test("a stale capture cannot remove a newly enqueued generation of the same event", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-generation-")), scope = `project:${"4".repeat(64)}`;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  const originalNow = Date.now;
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    const outer = processToolTraceRetry(root, scope, () => {
      Date.now = () => originalNow() + 6_000;
      assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "replayed_degraded_unknown");
      assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
      Date.now = originalNow;
      return { status: "captured" };
    });
    assert.equal(outer.reason_code, "capture_superseded");
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), true);
    Date.now = () => originalNow() + 6_000;
    assert.equal(processToolTraceRetry(root, scope, () => ({ status: "captured" })).status, "replayed_degraded_unknown");
  } finally { Date.now = originalNow; rmSync(root, { recursive: true, force: true }); }
});

test("a terminated worker leaves its in-flight tool event available for recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-retry-killed-capture-")), scope = `project:${"3".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const input = { session_host: "codex", hook_event_name: "PostToolUse", session_id: "session", turn_id: "turn", tool_use_id: "call", tool_name: "Edit" };
  let child: ReturnType<typeof spawn> | undefined;
  const originalNow = Date.now;
  try {
    assert.equal(enqueueToolTraceRetry(root, scope, input, 1024, 0).status, "queued");
    const code = `import {processToolTraceRetry} from ${JSON.stringify(moduleUrl)};processToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},()=>{process.stdout.write('capturing\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);return {status:'captured'}});`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
    const [chunk] = await once(child.stdout!, "data");
    assert.match(String(chunk), /capturing/u);
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), true);
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    Date.now = () => originalNow() + 6_000;
    let recovered: unknown;
    assert.equal(processToolTraceRetry(root, scope, event => { recovered = event.tool_use_id; return { status: "captured" }; }).status, "replayed_degraded_unknown");
    assert.equal(recovered, "call");
    assert.equal(hasPendingToolTraceRetry(root, scope, "session", "turn"), false);
  } finally { Date.now = originalNow; if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); }
});

test("multiple producers preserve explicit enqueue outcomes and bounded capacity", async t => {
  const root = mkdtempSync(join(tmpdir(), "craft-tool-retry-stress-")), scope = `project:${"7".repeat(64)}`;
  const moduleUrl = pathToFileURL(join(process.cwd(), "core/interfaces/codex-tool-trace-retry.ts")).href;
  const executable = promisify(execFile);
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  const run = async (worker: number, count: number, capacity: number) => {
    const code = `import {enqueueToolTraceRetry} from ${JSON.stringify(moduleUrl)}; const results=[]; for(let i=0;i<${count};i++){const start=performance.now();const result=enqueueToolTraceRetry(${JSON.stringify(root)},${JSON.stringify(scope)},{session_host:"codex",hook_event_name:"PostToolUse",session_id:"s",turn_id:"t",tool_use_id:"w${worker}-"+i,tool_name:"Edit"},${capacity},0);results.push({status:result.status,ms:performance.now()-start})} console.log(JSON.stringify(results));`;
    const result = await executable(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { env, timeout: 20_000 });
    return JSON.parse(result.stdout) as Array<{ status: string; code?: string; ms: number }>;
  };
  try {
    const started = performance.now();
    const outcomes = (await Promise.all(Array.from({ length: 8 }, (_, index) => run(index, 12, 128)))).flat();
    const counts = Object.fromEntries(["queued", "busy", "queue_full", "already_queued", "rejected"].map(status => [status, outcomes.filter(value => value.status === status).length]));
    assert.equal(outcomes.length, 96);
    assert.equal(counts.already_queued, 0);
    assert.equal(counts.rejected, 0);
    const ids = new Set<string>();
    let count = 0;
    for (;;) {
      const result = processToolTraceRetry(root, scope, event => { ids.add(String(event.tool_use_id)); return { status: "captured" }; });
      if (result.status === "idle") break;
      assert.equal(result.status, "replayed_degraded_unknown");
      count++;
    }
    assert.equal(count, counts.queued);
    assert.equal(ids.size, count);
    const capacityOutcomes = (await Promise.all(Array.from({ length: 8 }, (_, index) => run(index + 20, 1, 4)))).flat();
    const inserted = capacityOutcomes.filter(value => value.status === "queued").length;
    assert(inserted <= 4);
    assert(capacityOutcomes.every(value => ["queued", "queue_full", "busy"].includes(value.status)));
    let readback = 0;
    while (processToolTraceRetry(root, scope, () => ({ status: "captured" })).status === "replayed_degraded_unknown") readback++;
    assert.equal(readback, inserted);
    const timings = outcomes.map(value => value.ms).sort((a, b) => a - b);
    t.diagnostic(`producers=8 attempts=96 duration_ms=${Math.round(performance.now() - started)} enqueue_p95_ms=${Math.round(timings[Math.ceil(timings.length * .95) - 1]!)} enqueue_p99_ms=${Math.round(timings[Math.ceil(timings.length * .99) - 1]!)} outcomes=${JSON.stringify(counts)} failure_codes=${JSON.stringify(outcomes.filter(value => value.code).map(value => value.code))} drained=${count} bounded_queued=${inserted} bounded_outcomes=${JSON.stringify(capacityOutcomes.map(value => value.status))}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
