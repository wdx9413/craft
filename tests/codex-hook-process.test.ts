import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CodexHookBridge, codexProjectScope } from "../core/codex-hook-bridge.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths, sessionStorageScopeId } from "../core/infrastructure/paths.ts";
import { stableDigest } from "../core/digest.ts";
import { CraftService } from "../core/service.ts";
import { LocalSupervisor, SupervisorClient } from "../core/supervisor.ts";

interface HookCommand { command: string; timeout: number }
interface HookManifest { hooks: Record<string, Array<{ hooks: HookCommand[] }>> }
const root = resolve(import.meta.dirname, "..");
const hookBundle = process.env.CRAFT_TEST_HOOK_BUNDLE ?? join(root, "plugins/craft-context/dist/plugin/craft-codex-hook.cjs");

async function replayFixture(host: "codex" | "claude") {
  const temporary = await mkdtemp(join(tmpdir(), "craft-hook-process-"));
  const data = join(temporary, "data");
  const manifest = JSON.parse(await readFile(join(root, "plugins/craft-context/hooks", host === "codex" ? "codex-hooks.json" : "hooks.json"), "utf8")) as HookManifest;
  const bundle = hookBundle;
  const repository = join(temporary, "repo");
  const git = spawnSync("git", ["init", "-q", repository], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const store = await new CraftStore(craftPaths(data)).open();
  const service = await CraftService.open(store);
  const supervisor = new LocalSupervisor(service, store.paths);
  await supervisor.start();
  const bridge = new CodexHookBridge(service);
  const session = async (): Promise<JsonObject | null> => {
    const scope = codexProjectScope(repository)!;
    const result = await new SupervisorClient(store.paths).contextGet({ session_key: sessionStorageScopeId(host, `${host}-process`),
      key: `hook:session:${stableDigest({ scope }).slice(-24)}` });
    return result.status === "available" ? result.value as JsonObject : null;
  };
  const base = { cwd: repository, session_id: `${host}-process`, source: host };
  const execute = (event: JsonObject): Promise<JsonObject> => new Promise((resolveResult, reject) => {
    const eventName = String(event.hook_event_name);
    const handler = manifest.hooks[eventName]?.[0]?.hooks[0];
    assert(handler, `Missing ${host} ${eventName} command`);
    assert.equal(handler.command, `node "\${${host === "codex" ? "PLUGIN_ROOT" : "CLAUDE_PLUGIN_ROOT"}}/dist/plugin/craft-codex-hook.cjs" --member context${host === "claude" ? " --host claude" : ""}`);
    const child = spawn(process.execPath, [bundle, "--member", "context", ...(host === "claude" ? ["--host", "claude"] : [])], { cwd: repository,
      env: { PATH: process.env.PATH, CRAFT_DATA_DIR: data, CRAFT_CONTINUOUS_LEARNING: "0", NODE_NO_WARNINGS: "1" },
      stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      try {
        assert.equal(signal, null, stderr);
        assert.equal(code, 0, stderr);
        const output = JSON.parse(stdout) as JsonObject;
        if (eventName === "PostToolUse") assert.equal(output.trace_capture, undefined, "internal trace capture must not appear in Host output");
        if (eventName === "Stop") {
          assert.equal(output.trace_capture, undefined);
          assert.equal(output.automatic_candidate, undefined);
        }
        if (eventName === "UserPromptSubmit") {
          assert.equal(output.additionalContext, undefined, "additionalContext must not be emitted as a top-level Codex field");
          const specific = output.hookSpecificOutput as JsonObject | undefined;
          if (specific) {
            assert.equal(specific.hookEventName, "UserPromptSubmit");
            assert.equal(typeof specific.additionalContext, "string");
          }
        }
        resolveResult(output);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ ...base, ...event }));
  });
  return { store, bridge, execute, session, repository, async close() { await supervisor.close(); store.close(); await rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } };
}

for (const host of ["codex", "claude"] as const) {
  test(`${host} packaged Hook commands correlate separate processes and preserve concurrent verification signals`, async () => {
    const f = await replayFixture(host);
    try {
      await f.execute({ hook_event_name: "SessionStart" });
      await f.execute({ hook_event_name: "UserPromptSubmit", prompt: "Verify a fixture-only change without retaining this sentence" });
      await f.execute({ hook_event_name: "PostToolUse", tool_use_id: "edit", tool_name: "Edit" });
      await Promise.all(["npm test", "pytest"].map((command, index) => f.execute({ hook_event_name: "PostToolUse", tool_use_id: `verify-${index}`,
        tool_name: "Bash", tool_input: { command }, tool_response: { exit_code: 0 } })));
      const turn = (await f.session())!;
      const journal = (await f.bridge.journal.find({ cwd: f.repository, session_host: host, session_id: `${host}-process`, turn_id: String((turn.pending_turn_ids as string[])[0]) }, true))!;
      assert.equal((journal.signals as JsonObject[]).length, 3);
      assert.equal((journal.verification_receipts as JsonObject[]).length, 2,
        JSON.stringify((journal.signals as JsonObject[]).map(signal => ({ kind: signal.kind, outcome: signal.outcome, verifier: signal.verifier }))));
      assert.equal(journal.verification_outcome, "passed");
      await f.execute({ hook_event_name: "Stop" });
      const closed = (await f.bridge.journal.find({ cwd: f.repository, session_host: host, session_id: `${host}-process`, turn_id: String(journal.turn_id) }))!;
      assert(closed.closed_at);
      assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
      await f.execute({ hook_event_name: "Stop", turn_id: journal.turn_id });
      await f.execute({ hook_event_name: "PostToolUse", turn_id: journal.turn_id, tool_use_id: "late", tool_name: "Edit" });
      assert.deepEqual(await f.bridge.journal.find({ cwd: f.repository, session_host: host, session_id: `${host}-process`, turn_id: String(journal.turn_id) }), closed);
      assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
      assert(!JSON.stringify(closed).includes("fixture-only change"));
      assert.deepEqual((await f.session())!.pending_turn_ids, []);
      assert(f.store.list("activation_proof_receipt", 100).some(proof => proof.host === host && proof.event === "Stop"
        && proof.component === "experience" && proof.observation_written === true));
      assert.equal(f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed").length, 0);
    } finally { await f.close(); }
  });
}

test("concurrent packaged prompts reject ambiguous signals and session boundaries restore correlation", async () => {
  const f = await replayFixture("codex");
  try {
    await Promise.all(["one", "two"].map(prompt => f.execute({ hook_event_name: "UserPromptSubmit", prompt })));
    const diagnostics = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    const records = (await Promise.all(diagnostics.map(async name => (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", name), "utf8")))))
      .flatMap(content => content.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as JsonObject));
    const phases = new Map<string, string[]>();
    for (const record of records) phases.set(String(record.request_id), [...(phases.get(String(record.request_id)) ?? []), String(record.phase)]);
    assert.equal(phases.size, 2);
    assert([...phases.values()].every(value => value.length === 2 && value.includes("started") && value.includes("finished")));
    const session = (await f.session())!;
    assert.equal((session.pending_turn_ids as string[]).length, 2);
    const ambiguousTurns = await Promise.all((session.pending_turn_ids as string[]).map(turn_id => f.bridge.journal.find({ cwd: f.repository, session_id: "codex-process", turn_id })));
    assert.equal(ambiguousTurns.length, 2);
    assert(ambiguousTurns.every(turn => turn && typeof turn.context_receipt_id === "string" && (turn.signals as unknown[]).length === 0));
    await f.execute({ hook_event_name: "PostToolUse", tool_name: "Edit" });
    await f.execute({ hook_event_name: "Stop" });
    const afterAmbiguousEvents = await Promise.all((session.pending_turn_ids as string[]).map(turn_id => f.bridge.journal.find({ cwd: f.repository, session_id: "codex-process", turn_id })));
    assert.deepEqual(afterAmbiguousEvents, ambiguousTurns);
    await f.execute({ hook_event_name: "SessionEnd" });
    assert.equal(await f.session(), null);
    await f.execute({ hook_event_name: "SessionStart" });
    await f.execute({ hook_event_name: "UserPromptSubmit", prompt: "fresh" });
    await f.execute({ hook_event_name: "PostToolUse", tool_name: "Edit" });
    const currentTurnId = String(((await f.session())!.pending_turn_ids as string[])[0]);
    const edited = (await f.bridge.journal.find({ cwd: f.repository, session_id: "codex-process", turn_id: currentTurnId }, true))!;
    assert.equal(edited.has_edit, true);
    assert.equal((edited.signals as JsonObject[]).length, 1, "the new session must not inherit earlier signals");
  } finally { await f.close(); }
});

test("packaged Hook returns promptly instead of waiting on the full SQLite lock timeout", async (t) => {
  const f = await replayFixture("codex");
  let locked = false;
  try {
    f.store.database.exec("BEGIN IMMEDIATE");
    locked = true;
    const started = performance.now();
    const child = spawnSync(process.execPath, [hookBundle, "--member", "context"], {
      cwd: root, encoding: "utf8", timeout: 4_000,
      env: { PATH: process.env.PATH, CRAFT_DATA_DIR: f.store.paths.root, NODE_NO_WARNINGS: "1" },
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: f.store.paths.root, session_id: "busy-timeout", prompt: "verify the change" }),
    });
    const elapsed = performance.now() - started;
    f.store.database.exec("ROLLBACK");
    locked = false;
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 0, child.stderr);
    const traces = f.store.list("trace_event", 1_000);
    assert(traces.some(event => event.operation_id === "handle.context.UserPromptSubmit" && event.error_class === "STORAGE_BUSY"));
    const diagnosticFiles = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    const diagnosticRows = (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", diagnosticFiles[0]!), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line) as JsonObject);
    const contention = diagnosticRows[1]!;
    t.diagnostic(`Hook elapsed_ms=${elapsed.toFixed(0)}; phases=${JSON.stringify(contention)}`);
    assert.equal(contention.outcome, "failed");
    assert.equal(contention.error_code, "STORAGE_BUSY");
    assert(Number(contention.handler_ms) > 0);
    // The promise is about lock waiting, which the hook measures itself. A wall
    // clock here would also charge node startup and cold bundle loading, which
    // vary with machine load and say nothing about contention.
    assert.equal(contention.busy_timeout_ms, 100, "Hook mode must narrow the SQLite writer wait");
    assert(Number.isSafeInteger(contention.waited_ms) && Number(contention.waited_ms) < 1_000,
      `Hook exceeded its contention response budget: ${JSON.stringify(contention)}`);
    // A Hook that hangs is caught by the spawn timeout instead.
    assert(elapsed < 4_000, `Hook did not return before its spawn deadline: ${elapsed.toFixed(0)}ms`);
  } finally {
    if (locked) f.store.database.exec("ROLLBACK");
    await f.close();
  }
});

test("packaged PostToolUse records an edit while the central database has a writer", async () => {
  const f = await replayFixture("codex");
  let locked = false;
  try {
    await f.execute({ hook_event_name: "UserPromptSubmit", prompt: "verify a fixture edit" });
    f.store.database.exec("BEGIN IMMEDIATE");
    locked = true;
    const started = performance.now();
    const result = await f.execute({ hook_event_name: "PostToolUse", tool_use_id: "locked-edit", tool_name: "Edit", tool_input: { file_path: join(f.repository, "fixture.ts") } });
    const elapsed = performance.now() - started;
    f.store.database.exec("ROLLBACK");
    locked = false;
    assert(elapsed < 3_000, `PostToolUse exceeded its Host-facing response budget: ${elapsed.toFixed(0)}ms`);
    const turnId = String(((await f.session())!.pending_turn_ids as string[])[0]);
    const journal = (await f.bridge.journal.find({ cwd: f.repository, session_id: "codex-process", turn_id: turnId }))!;
    assert((journal.signals as JsonObject[]).some(signal => signal.kind === "edit"));
    assert.match(String(result.systemMessage), /存储繁忙.*轨迹未能记录/u);
    const diagnostics = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    const records = (await Promise.all(diagnostics.map(async name => (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", name), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line) as JsonObject)))).flat();
    assert(records.some(record => record.event === "PostToolUse" && record.outcome === "completed"));
  } finally {
    if (locked) f.store.database.exec("ROLLBACK");
    await f.close();
  }
});

test("packaged PostToolUse preserves same-turn signals under concurrent Hook processes", async t => {
  const f = await replayFixture("codex");
  const calls = 16;
  try {
    await f.execute({ hook_event_name: "UserPromptSubmit", turn_id: "stress-turn", prompt: "Run a concurrent Hook persistence regression." });
    await Promise.all(Array.from({ length: calls }, (_, index) => f.execute({ hook_event_name: "PostToolUse", turn_id: "stress-turn",
      tool_use_id: `stress-${index}`, tool_name: index % 2 ? "Edit" : "Bash",
      ...(index % 2 ? {} : { tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } }) })));
    const diagnosticFiles = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    const diagnosticRecords = (await Promise.all(diagnosticFiles.map(async name =>
      (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", name), "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as JsonObject)))).flat();
    const runtimes = diagnosticRecords.filter(record => record.phase === "finished").map(record => Number(record.process_elapsed_ms)).sort((a, b) => a - b);
    const postToolRuntimes = diagnosticRecords.filter(record => record.phase === "finished" && record.event === "PostToolUse")
      .map(record => Number(record.process_elapsed_ms)).sort((a, b) => a - b);
    const percentile = (values: number[], q: number) => values[Math.ceil(values.length * q) - 1] ?? 0;
    const failures = diagnosticRecords.filter(record => record.event === "PostToolUse" && record.outcome === "failed");
    assert.equal(failures.length, 0, JSON.stringify({ failures: failures.map(record => record.error_code),
      p95_process_elapsed_ms: runtimes[Math.ceil(runtimes.length * 0.95) - 1], max_process_elapsed_ms: runtimes.at(-1) }));
    // Wall-clock budget for 16 concurrently spawned Hook processes. The whole
    // suite runs test files in parallel, so a loaded CI host can add a couple
    // of seconds of scheduling delay; 5s still catches a real serialisation or
    // hang regression while staying stable under that load.
    assert(runtimes.at(-1)! < 5_000, `Concurrent PostToolUse exceeded 5s: max ${runtimes.at(-1)}ms`);
    assert.equal(diagnosticRecords.filter(record => record.event === "PostToolUse" && record.outcome === "completed").length, calls);
    t.diagnostic(`16 concurrent PostToolUse process elapsed ms: p50=${percentile(postToolRuntimes, 0.5)} p95=${percentile(postToolRuntimes, 0.95)} max=${percentile(postToolRuntimes, 1)}`);
    const journal = (await f.bridge.journal.find({ cwd: f.repository, session_id: "codex-process", turn_id: "stress-turn" }))!;
    const signals = journal.signals as JsonObject[];
    assert.equal(signals.length, calls);
    assert.equal(new Set(signals.map(item => item.id)).size, calls);
  } finally { await f.close(); }
});

test("packaged Hook skips SQLite for PostToolUse events that cannot produce a signal", async () => {
  const f = await replayFixture("codex");
  try {
    const result = await f.execute({ hook_event_name: "PostToolUse", tool_name: "UnregisteredTool", tool_input: {}, tool_response: { exit_code: 0 } });
    assert.deepEqual(result, {});
    assert.equal(f.store.list("trace_event", 100).filter(event => event.operation_id === "handle.context.PostToolUse").length, 0);
    const diagnostics = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    assert.equal(diagnostics.length, 1);
    const records = (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", diagnostics[0]!), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line) as JsonObject);
    assert.deepEqual(records.map(record => record.phase), ["started", "finished"]);
    assert.equal(records[1]!.store_open_ms, 0);
    assert.equal(records[1]!.handler_ms, 0);
  } finally { await f.close(); }
});

test("Context SessionStart records its completed runtime receipt", async () => {
  const f = await replayFixture("codex");
  try {
    const now = new Date().toISOString();
    // A maintenance-only legacy row must not prevent a short-lived Hook from
    // recording its trace. Full CLI/MCP startup still validates it.
    f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("memory_ledger", "legacy-invalid", 1, "{", now, now);
    await f.execute({ hook_event_name: "SessionStart" });
    assert.equal(f.store.list("trace_event", 100).some(event => event.operation_id === "handle.context.SessionStart"), false);
    assert.equal(f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.lifecycle").length, 0);
    const files = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    assert.equal(files.length, 1);
    const records = (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", files[0]!), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line) as JsonObject);
    assert.deepEqual(records.map(record => record.phase), ["started", "finished"]);
    assert.equal(records[1]!.event, "SessionStart");
    assert.equal(records[1]!.outcome, "completed");
    assert.equal(typeof records[1]!.store_open_ms, "number");
    assert.equal(f.store.database.prepare("SELECT payload_json FROM records WHERE kind='memory_ledger' AND id='legacy-invalid'")
      .get()?.payload_json, "{");
  } finally { await f.close(); }
});

test("Context SessionStart ensures and reloads the user LaunchAgent", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "craft-hook-launch-agent-"));
  const home = join(temporary, "home"), data = await mkdtemp(join(homedir(), ".craft-hook-launch-agent-data-")), bin = join(temporary, "bin");
  const state = join(temporary, "launch-agent-loaded"), log = join(temporary, "launchctl.log");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(bin, { recursive: true })]);
  const launchctl = join(bin, "launchctl");
  await writeFile(launchctl, `#!/usr/bin/env node
const { appendFileSync, existsSync, writeFileSync, unlinkSync } = require("node:fs");
const [action] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
if (action === "print") { if (!existsSync(${JSON.stringify(state)})) process.exit(113); process.stdout.write("loaded"); }
else if (action === "bootstrap") writeFileSync(${JSON.stringify(state)}, "loaded");
else if (action === "bootout") { try { unlinkSync(${JSON.stringify(state)}); } catch {} }
`, { mode: 0o700 });
  await chmod(launchctl, 0o700);
  const hook = hookBundle;
  const run = () => new Promise<{ stdout: string; stderr: string; code: number | null }>((resolveResult, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", hook, "--member", "context"], { cwd: root,
      env: { ...process.env, HOME: home, CRAFT_DATA_DIR: data, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, NODE_NO_WARNINGS: "1" },
      stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolveResult({ stdout, stderr, code }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", session_id: "launch-agent-session" }));
  });
  try {
    const first = await run();
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), "{}");
    assert.equal(first.stderr, "");
    assert.equal(await readFile(state, "utf8"), "loaded");
    const plist = await readFile(join(home, "Library", "LaunchAgents", "com.craft.learning-worker.plist"), "utf8");
    assert.match(plist, /CRAFT_LEARNING_COMPONENTS/u);
    assert(plist.includes(join(resolve(hookBundle, ".."), "craft-experience-learning-worker.js")), "LaunchAgent must point into this packaged plugin");
    const second = await run();
    assert.equal(second.code, 0, second.stderr);
    const invocations = (await readFile(log, "utf8")).trim().split("\n");
    assert.deepEqual(invocations.map(line => line.split(" ")[0]), ["print", "print", "bootstrap", "print"]);
    await writeFile(join(home, "Library", "LaunchAgents", "com.craft.learning-worker.plist"), "foreign service", "utf8");
    const conflict = await run();
    assert.equal(conflict.code, 0, conflict.stderr);
    assert.equal(conflict.stdout.trim(), "{}");
    assert.match(conflict.stderr, /Learning Worker ensure failed/u);
    const diagnosticFiles = await readdir(join(data, "trace", "hook-runtime", "v1"));
    assert.equal(diagnosticFiles.length, 3);
    const records = (await Promise.all(diagnosticFiles.map(async name => (await readFile(join(data, "trace", "hook-runtime", "v1", name), "utf8")))))
      .flatMap(content => content.trim().split("\n").map(line => JSON.parse(line) as JsonObject));
    const finished = records.filter(record => record.phase === "finished");
    assert.equal(finished.length, 3);
    assert.equal(finished.filter(record => record.outcome === "completed" && record.store_open_ms === 0).length, 2);
    assert(finished.some(record => record.outcome === "failed" && record.error_code));
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await rm(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("packaged Hook records event and phase timings without logging prompt content", async () => {
  const f = await replayFixture("codex");
  try {
    await f.execute({ hook_event_name: "UserPromptSubmit", prompt: "sensitive prompt must not be logged" });
    const directory = join(f.store.paths.root, "trace", "hook-runtime", "v1");
    const names = await readdir(directory);
    assert.equal(names.length, 1);
    const records = (await readFile(join(directory, names[0]!), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as JsonObject);
    assert.deepEqual(records.map(record => record.phase), ["started", "finished"]);
    assert.equal(records[0]!.event, "UserPromptSubmit");
    assert.equal(records[0]!.member, "context");
    assert.equal(records[1]!.store_open_ms === undefined, false);
    assert.equal(records[1]!.handler_ms === undefined, false);
    assert.equal(records[1]!.process_elapsed_ms === undefined, false);
    assert.equal(records[1]!.input_read_ms === undefined, false);
    assert.equal(records[1]!.input_parse_ms === undefined, false);
    assert.equal(records[1]!.output_write_ms === undefined, false);
    assert.equal(records[1]!.store_close_ms === undefined, false);
    assert(!JSON.stringify(records).includes("sensitive prompt must not be logged"));
    assert(!JSON.stringify(records).includes("codex-process"));
  } finally { await f.close(); }
});

test("packaged Hook persists bounded lock wait in fallback diagnostics", async () => {
  const f = await replayFixture("codex");
  let locked = false;
  try {
    f.store.database.exec("BEGIN IMMEDIATE");
    locked = true;
    const child = spawnSync(process.execPath, [hookBundle, "--member", "context"], {
      cwd: root, encoding: "utf8", timeout: 4_000,
      env: { PATH: process.env.PATH, CRAFT_DATA_DIR: f.store.paths.root, NODE_NO_WARNINGS: "1" },
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: f.store.paths.root, session_id: "busy-timeout", prompt: "verify the change" }),
    });
    f.store.database.exec("ROLLBACK");
    locked = false;
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 0, child.stderr);
    const files = await readdir(join(f.store.paths.root, "trace", "hook-runtime", "v1"));
    const rows = (await readFile(join(f.store.paths.root, "trace", "hook-runtime", "v1", files[0]!), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line) as JsonObject);
    assert.equal(rows[1]!.error_code, "STORAGE_BUSY");
    assert(Number.isSafeInteger(rows[1]!.waited_ms) && Number(rows[1]!.waited_ms) >= 0);
  } finally {
    if (locked) f.store.database.exec("ROLLBACK");
    await f.close();
  }
});
