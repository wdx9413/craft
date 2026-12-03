import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalMaintenanceWorker, MaintenanceKernel } from "../core/maintenance.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";

async function fixture() { const root = await mkdtemp(path.join(tmpdir(), "craft-maintenance-")); const paths = craftPaths(root); const store = await new CraftStore(paths).open(); const service = new CraftService(store); return { root, paths, store, service, kernel: new MaintenanceKernel(service) }; }
type PrivateWorker = { acquire(retry?: boolean): Promise<void>; release(): Promise<void>; heartbeat(now: string): Promise<void>; reclaimStale(): Promise<void>; assertSameOwner(expected: JsonObject, actual: JsonObject): void };

test("worker releases each completed wait listener and cancellation leaves no listener or lock", async () => {
  const f = await fixture(); const controller = new AbortController(); const listenerCounts: number[] = [];
  try {
    const worker = new LocalMaintenanceWorker(f.kernel, f.paths, { afterTick: async () => {
      listenerCounts.push(getEventListeners(controller.signal, "abort").length);
    } });
    assert.equal((await worker.run({ intervalMs: 100, maxTicks: 3, signal: controller.signal })).ticks, 3);
    assert.deepEqual(listenerCounts, [0, 0, 0]);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal((await worker.run({ intervalMs: 100, maxTicks: 2 })).ticks, 2);
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    controller.signal.addEventListener = (...args: Parameters<AbortSignal["addEventListener"]>) => {
      originalAdd(...args); controller.abort();
    };
    assert.equal((await worker.run({ intervalMs: 10_000, maxTicks: 2, signal: controller.signal })).ticks, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await assert.rejects(readFile(path.join(f.paths.runtimeDir, "maintenance.lock.json")), { code: "ENOENT" });
    assert.equal((await worker.status()).status, "stopped");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("stale lock tokens remain opaque metadata rather than recovery paths", async () => {
  const f = await fixture();
  try {
    const lock = path.join(f.paths.runtimeDir, "maintenance.lock.json");
    const owner = { pid: 999, token: "../outside/old\\lock", host: "host", heartbeat_at: new Date(Date.now() - 10_000).toISOString() };
    await writeFile(lock, JSON.stringify(owner));
    const worker = new LocalMaintenanceWorker(f.kernel, f.paths, { host: "host", staleAfterMs: 1_000, isProcessAlive: () => false });
    assert.equal((await worker.run({ maxTicks: 1 })).ticks, 1);
    const recovered = (await readdir(f.paths.runtimeDir)).filter((name) => name.startsWith("maintenance.lock.recovered."));
    assert.equal(recovered.length, 1);
    assert.match(recovered[0], /^maintenance\.lock\.recovered\.\d+\.[a-f0-9]{64}\.json$/);
    assert.deepEqual(JSON.parse(await readFile(path.join(f.paths.runtimeDir, recovered[0]), "utf8")), owner);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance schedules populated lifecycle projections and records their actual counts", async () => {
  const f = await fixture();
  try {
    const now = "2030-01-01T00:00:00.000Z"; const calls: JsonObject[] = [];
    f.store.create("trace", "trace", {});
    f.store.create("knowledge_claim", "claim", { scope: "global" });
    f.store.create("memory_ledger", "memory", {});
    f.service.traceRetentionSweep = (args) => { calls.push({ component: "trace", ...args }); return { archived: 2, deleted: 1 }; };
    f.service.knowledgeExpirySweep = (args) => { calls.push({ component: "knowledge", ...args }); return { count: 3 }; };
    f.service.memoryExpirySweep = (args) => { calls.push({ component: "memory", ...args }); return { count: 4 }; };
    const result = f.kernel.tick({ now, limit: 5 });
    assert.deepEqual(calls, [{ component: "trace", now, limit: 5 }, { component: "knowledge", now }, { component: "memory", now }]);
    for (const record of [result.status, result.receipt] as JsonObject[]) {
      assert.equal(record.trace_archived, 2); assert.equal(record.trace_deleted, 1);
      assert.equal(record.expired_knowledge, 3); assert.equal(record.expired_memory, 4);
    }
    f.store.create("memory_candidate", "candidate", {}); calls.length = 0;
    f.kernel.tick({ now }); assert.equal(calls.filter((call) => call.component === "memory").length, 1);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance records a failed trace partition probe without stopping other components", async () => {
  const f = await fixture();
  try {
    const project = path.join(f.root, "removed-project");
    await mkdir(project);
    f.store.create("scope_alias", "removed-project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "removed-project" } });
    f.store.bindProjectTrace("removed-trace", "removed-project", project);
    f.store.create("trace", "removed-trace", { status: "completed" });
    f.store.create("knowledge_claim", "active-claim", { scope: "global" });
    let expiryCalled = false;
    f.service.knowledgeExpirySweep = () => { expiryCalled = true; return { count: 1 }; };
    await rm(project, { recursive: true });
    const first = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z", base_backoff_ms: 100 });
    assert.equal((first.status as JsonObject).status, "degraded");
    assert.equal(expiryCalled, true);
    const supportsPartial = "countTraceRecordsPartial" in f.store;
    assert.equal((first.outcomes as JsonObject[]).some(item => item.component === "trace_retention" && item.status === (supportsPartial ? "partial" : "failed")), true);
    const retry = f.kernel.tick({ now: "2030-01-01T00:00:00.050Z", base_backoff_ms: 100 });
    assert.equal((retry.outcomes as JsonObject[]).some(item => item.component === "trace_retention" && item.status === "backoff"), true);
    await mkdir(project);
    let retentionCalled = false;
    f.service.traceRetentionSweep = () => { retentionCalled = true; return { archived: 0, deleted: 0, incomplete: supportsPartial, omitted_project_count: 1, omitted_projects: [] }; };
    const recovered = f.kernel.tick({ now: "2030-01-01T00:00:01.000Z", base_backoff_ms: 100 });
    assert.equal(retentionCalled, true);
    assert.equal((recovered.status as JsonObject).status, "degraded");
    assert.equal(f.store.get("project_lifecycle", "removed-project").status, "identity_review");
    assert.equal(f.store.get("maintenance_component", "trace_retention").consecutive_failures, supportsPartial ? 2 : 0);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance clears a previous probe failure when the component has no remaining records", async () => {
  const f = await fixture();
  try {
    f.store.create("maintenance_component", "trace_retention", { status: "degraded", consecutive_failures: 1, next_retry_at: "2030-01-01T00:00:00.000Z" });
    const result = f.kernel.tick({ now: "2030-01-01T00:00:01.000Z" });
    assert.equal((result.status as JsonObject).status, "healthy");
    assert.equal(f.store.get("maintenance_component", "trace_retention").status, "healthy");
    assert.equal(f.store.get("maintenance_component", "trace_retention").consecutive_failures, 0);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance leaves an idle, already healthy component unchanged", async () => {
  const f = await fixture();
  try {
    const saved = f.store.create("maintenance_component", "trace_retention", { status: "healthy" });
    const result = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal((result.status as JsonObject).status, "healthy");
    assert.equal(result.trace_retention, null);
    assert.equal(f.store.get("maintenance_component", "trace_retention").version, saved.version);
    assert.equal((result.outcomes as JsonObject[]).some(item => item.component === "trace_retention"), false);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance retains strict Trace scheduling with an older store API", async () => {
  const f = await fixture();
  try {
    Object.defineProperty(f.store, "countTraceRecordsPartial", { configurable: true, value: undefined });
    f.store.create("trace", "legacy-store-trace", { status: "running" });
    let calls = 0;
    f.service.traceRetentionSweep = () => { calls++; return { archived: 0, deleted: 0 }; };
    const result = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal(calls, 1);
    assert.equal((result.status as JsonObject).status, "healthy");
    assert.equal(f.store.get("maintenance_component", "trace_retention").status, "healthy");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance discovers projects from identity records without path aliases", async () => {
  const f = await fixture();
  try {
    const project = path.join(f.root, "missing-identity-project");
    f.store.create("project_identity", "identity-only", { local_path_alias: project });
    f.store.create("project_identity", "missing-path", { status: "active" });
    f.store.create("project_identity", "archived", { status: "registry_archived", local_path_alias: project });
    const result = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal((result.status as JsonObject).status, "degraded");
    assert.equal(f.store.get("project_lifecycle", "identity-only").reason, "path_missing");
    assert.equal((result.project_lifecycle as JsonObject).scanned_count, 1);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance still checks an unresolved lifecycle record after its project registration disappears", async () => {
  const f = await fixture();
  try {
    f.store.create("project_lifecycle", "orphaned-registration", { status: "unavailable", reason: "path_missing" });
    const result = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal((result.project_lifecycle as JsonObject).unresolved_count, 1);
    assert.equal((result.outcomes as JsonObject[]).some(item => item.component === "project_lifecycle_health" && item.status === "degraded"), true);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance marks a truncated project registry incomplete even if the observed page has no more projects", async () => {
  const f = await fixture();
  try {
    const project = path.join(f.root, "project"); await mkdir(project);
    const insert = f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
    const payload = JSON.stringify({ status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "one" } });
    f.store.transaction(() => { for (let i = 0; i < 100_001; i++) insert.run("scope_alias", `alias-${i}`, 1, payload, "2030-01-01", "2030-01-01"); });
    const result = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z", limit: 1 });
    const lifecycle = result.project_lifecycle as JsonObject;
    assert.equal(lifecycle.registry_complete, false);
    assert.equal(lifecycle.unresolved_count, 0);
    assert.equal(lifecycle.has_more, true);
    assert.equal(lifecycle.registry_overflow, true);
    assert.equal(lifecycle.remaining_project_count_lower_bound, true);
    assert.equal((result.status as JsonObject).status, "degraded");
    assert.equal((result.outcomes as JsonObject[]).some(item => item.component === "project_lifecycle_health" && item.registry_complete === false), true);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance marks a partially scanned registry degraded until the remaining page is checked", async () => {
  const f = await fixture();
  try {
    for (const id of ["a", "b"]) {
      const project = path.join(f.root, id); await mkdir(project);
      f.store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id } });
    }
    const first = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z", limit: 1 });
    assert.equal((first.status as JsonObject).status, "degraded");
    assert.equal((first.project_lifecycle as JsonObject).unresolved_count, 0);
    assert.equal((first.project_lifecycle as JsonObject).has_more, true);
    assert.equal((first.outcomes as JsonObject[]).some(item => item.component === "project_lifecycle_health" && item.scan_incomplete === true), true);
    const second = f.kernel.tick({ now: "2030-01-01T00:00:01.000Z", limit: 1 });
    assert.equal((second.project_lifecycle as JsonObject).has_more, false);
    assert.equal((second.status as JsonObject).status, "healthy");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("maintenance tick safely reconciles bounded control-plane state and persists health", async () => {
  const f = await fixture(); f.store.create("hub_source", "hub", { status: "active" });
  const first = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z", limit: 5 }); assert.equal((first.status as JsonObject).status, "healthy"); assert.equal((first.receipt as JsonObject).status, "passed"); assert.equal((first.attention as JsonObject).count, 0); assert.equal((first.status as JsonObject).attention_count, 0);
  const second = f.kernel.tick({ now: "2030-01-01T00:01:00.000Z" }); assert.equal((second.status as JsonObject).version, 2);
  assert.throws(() => f.kernel.tick({ now: "never" }), /ISO/); assert.throws(() => f.kernel.tick({ limit: 0 }), /between/); f.store.close();
});

test("local worker owns one cross-platform lock, heartbeats, stops, and reports status", async () => {
  const f = await fixture(); let afterTicks = 0; const worker = new LocalMaintenanceWorker(f.kernel, f.paths, { afterTick: async () => { afterTicks += 1; } });
  assert.deepEqual(await worker.status(), { status: "not_started" });
  const times = ["2030-01-01T00:00:00.000Z", "2030-01-01T00:00:01.000Z"]; let waits = 0;
  const result = await worker.run({ intervalMs: 100, maxTicks: 2, now: () => times.shift()!, wait: async () => { waits += 1; } });
  assert.deepEqual(result, { status: "stopped", ticks: 2 }); assert.equal(waits, 1); assert.equal(afterTicks, 2); assert.equal((await worker.status()).status, "stopped");
  assert.equal(await worker.run({ maxTicks: 1 }).then((item) => item.ticks), 1);
  const controller = new AbortController(); controller.abort(); assert.equal((await worker.run({ maxTicks: 1, signal: controller.signal })).ticks, 0);
  // The abort must land while the default wait is pending, not while the first
  // tick is still doing file I/O. A 50ms abort raced that work under parallel
  // test load, which skipped the default wait and left it uncovered.
  const live = new AbortController(); setTimeout(() => live.abort(), 250); assert.equal((await worker.run({ intervalMs: 10_000, maxTicks: 2, signal: live.signal })).ticks, 1);
  await writeFile(path.join(f.paths.runtimeDir, "maintenance-worker.json"), "not-json"); await assert.rejects(() => worker.status(), SyntaxError);
  await assert.rejects(() => worker.run({ intervalMs: 99 }), /interval_ms/); await assert.rejects(() => worker.run({ maxTicks: 0 }), /max_ticks/); f.store.close();
});

test("worker lock rejects concurrency, ownership drift, missing locks, and filesystem failures", async () => {
  const f = await fixture(); const first = new LocalMaintenanceWorker(f.kernel, f.paths); const second = new LocalMaintenanceWorker(f.kernel, f.paths);
  await (first as unknown as PrivateWorker).acquire(); await writeFile(path.join(f.paths.runtimeDir, "maintenance-worker.json"), JSON.stringify({ status: "running", token: first.token })); assert.equal((await first.status()).online, true);
  await assert.rejects(() => second.run({ maxTicks: 1 }), /already running/); await assert.rejects(() => (second as unknown as PrivateWorker).acquire(false), /changed during recovery/); await (first as unknown as PrivateWorker).release();
  await (first as unknown as PrivateWorker).release(); await (first as unknown as PrivateWorker).acquire();
  const lock = path.join(f.paths.runtimeDir, "maintenance.lock.json"); await writeFile(lock, JSON.stringify({ token: "changed" }));
  await assert.rejects(() => (first as unknown as PrivateWorker).release(), /ownership changed/); await unlink(lock);
  await writeFile(lock, JSON.stringify({ token: "changed" })); await assert.rejects(() => (first as unknown as PrivateWorker).heartbeat(new Date().toISOString()), /ownership changed/); await unlink(lock);
  await writeFile(path.join(f.paths.runtimeDir, "maintenance-worker.json"), JSON.stringify({ status: "running", token: "x" })); await writeFile(lock, "{");
  await assert.rejects(() => first.status(), SyntaxError); await unlink(lock);
  const brokenPaths = { ...f.paths, runtimeDir: path.join(f.root, "missing", "nested") }; const broken = new LocalMaintenanceWorker(f.kernel, brokenPaths);
  await assert.rejects(() => broken.run({ maxTicks: 1 }), /ENOENT/); await mkdir(brokenPaths.runtimeDir, { recursive: true }); await writeFile(path.join(brokenPaths.runtimeDir, "maintenance.lock.json"), "{");
  await assert.rejects(() => (broken as unknown as PrivateWorker).release(), SyntaxError); f.store.close();
});

test("stale lock takeover requires the same host, a dead process, and an expired valid heartbeat", async () => {
  const f = await fixture(); const lock = path.join(f.paths.runtimeDir, "maintenance.lock.json"); const old = new Date(Date.now() - 10_000).toISOString();
  const worker = new LocalMaintenanceWorker(f.kernel, f.paths, { host: "host", staleAfterMs: 1_000, isProcessAlive: () => false });
  await writeFile(lock, JSON.stringify({ pid: 999, token: "old", host: "host", heartbeat_at: old })); assert.equal((await worker.run({ maxTicks: 1 })).ticks, 1);
  assert.equal((await readdir(f.paths.runtimeDir)).some((name) => name.startsWith("maintenance.lock.recovered.")), true);
  for (const owner of [{ pid: 999, token: "foreign", host: "other", heartbeat_at: old }, { pid: 999, token: "live", host: "host", heartbeat_at: old },
    { pid: 999, token: "recent", host: "host", heartbeat_at: new Date().toISOString() }, { pid: 999, token: "invalid", host: "host", heartbeat_at: "never" }]) {
    await writeFile(lock, JSON.stringify(owner)); const live = new LocalMaintenanceWorker(f.kernel, f.paths, { host: "host", staleAfterMs: 1_000, isProcessAlive: () => owner.token === "live" });
    await assert.rejects(() => (live as unknown as PrivateWorker).reclaimStale(), /already running/); await unlink(lock);
  }
  (worker as unknown as PrivateWorker).assertSameOwner({ token: "a" }, { token: "a" }); assert.throws(() => (worker as unknown as PrivateWorker).assertSameOwner({ token: "a" }, { token: "b" }), /changed during recovery/);
  const native = new LocalMaintenanceWorker(f.kernel, f.paths); assert.equal(native.isProcessAlive(0), false); assert.equal(native.isProcessAlive(process.pid), true);
  const originalKill = process.kill; try { process.kill = (() => { const error = new Error("gone") as NodeJS.ErrnoException; error.code = "ESRCH"; throw error; }) as typeof process.kill; assert.equal(native.isProcessAlive(1), false);
    process.kill = (() => { const error = new Error("denied") as NodeJS.ErrnoException; error.code = "EPERM"; throw error; }) as typeof process.kill; assert.equal(native.isProcessAlive(1), true); } finally { process.kill = originalKill; }
  assert.throws(() => new LocalMaintenanceWorker(f.kernel, f.paths, { staleAfterMs: 10 }), /stale_after_ms/); f.store.close();
});

test("maintenance isolates component failures, fingerprints errors, backs off, opens, and recovers", async () => {
  const f = await fixture(); f.store.create("hub_source", "hub", { status: "active" });
  const originals = { recovery: f.service.recoveryLeaseRecover.bind(f.service), hydration: f.service.hydrationLeaseRecover.bind(f.service),
    speculative: f.service.speculativeExpire.bind(f.service), acceptance: f.service.acceptanceEvaluationRecover.bind(f.service), projection: f.service.recoveryQueueRefresh.bind(f.service), hub: f.service.supplyChainReconcile.bind(f.service), attention: f.service.attentionRefresh.bind(f.service) };
  f.service.recoveryLeaseRecover = (() => { throw new Error("secret detail"); }) as typeof f.service.recoveryLeaseRecover;
  f.service.hydrationLeaseRecover = (() => { throw new Error("hydrate"); }) as typeof f.service.hydrationLeaseRecover;
  f.service.speculativeExpire = (() => { throw new Error("expire"); }) as typeof f.service.speculativeExpire;
  f.service.acceptanceEvaluationRecover = (() => { throw new Error("acceptance"); }) as typeof f.service.acceptanceEvaluationRecover;
  f.service.recoveryQueueRefresh = (() => { throw new Error("project"); }) as typeof f.service.recoveryQueueRefresh;
  f.service.supplyChainReconcile = (() => { throw "hub failure"; }) as typeof f.service.supplyChainReconcile;
  f.service.attentionRefresh = (() => { throw new Error("attention"); }) as typeof f.service.attentionRefresh;
  const first = f.kernel.tick({ now: "2030-01-01T00:00:00.000Z", base_backoff_ms: 100, max_backoff_ms: 200 });
  assert.equal((first.status as JsonObject).status, "degraded"); assert.equal(first.recovery, null); assert.equal((first.reconciliations as JsonObject[]).length, 0);
  const failure = f.store.list("maintenance_failure", 20)[0]; assert.equal(failure.error_type === "Error" || failure.error_type === "NonErrorThrow", true); assert.equal(JSON.stringify(failure).includes("secret detail"), false);
  const backedOff = f.kernel.tick({ now: "2030-01-01T00:00:00.050Z", base_backoff_ms: 100, max_backoff_ms: 200 }); assert.equal((backedOff.outcomes as JsonObject[]).every((item) => item.status === "backoff"), true);
  f.kernel.tick({ now: "2030-01-01T00:00:00.100Z", base_backoff_ms: 100, max_backoff_ms: 200 });
  f.kernel.tick({ now: "2030-01-01T00:00:00.300Z", base_backoff_ms: 100, max_backoff_ms: 200 }); assert.equal(f.store.get("maintenance_component", "recovery_leases").status, "open");
  f.service.recoveryLeaseRecover = originals.recovery; f.service.hydrationLeaseRecover = originals.hydration; f.service.speculativeExpire = originals.speculative; f.service.acceptanceEvaluationRecover = originals.acceptance;
  f.service.recoveryQueueRefresh = originals.projection; f.service.supplyChainReconcile = originals.hub; f.service.attentionRefresh = originals.attention;
  const recovered = f.kernel.tick({ now: "2030-01-01T00:00:00.500Z", base_backoff_ms: 100, max_backoff_ms: 200 }); assert.equal((recovered.status as JsonObject).status, "healthy"); assert.equal(f.store.get("maintenance_component", "recovery_leases").consecutive_failures, 0);
  assert.throws(() => f.kernel.tick({ base_backoff_ms: 99 }), /base_backoff_ms/); assert.throws(() => f.kernel.tick({ base_backoff_ms: 500, max_backoff_ms: 400 }), /max_backoff_ms/); f.store.close();
});
