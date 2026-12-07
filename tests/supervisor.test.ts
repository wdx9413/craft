import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicPrivateJson, craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { assertSupervisorOwner, LocalSupervisor, SupervisorClient } from "../core/supervisor.ts";

async function fixture(name: string) { const root = join(tmpdir(), `craft-supervisor-${name}-${process.pid}-${Date.now()}`); const paths = craftPaths(root); const store = await new CraftStore(paths).open(); const service = new CraftService(store); return { root, paths, store, service }; }
function raw(url: string, method: string, token: string, body: string): Promise<{ status: number; value: JsonObject }> { return new Promise((resolve, reject) => { const data = Buffer.from(body); const req = request(url, { method, headers: { authorization: `Bearer ${token}`, "content-length": data.length } }, (res) => { const chunks: Buffer[] = []; res.on("data", (chunk: Buffer) => chunks.push(chunk)); res.on("end", () => { try { resolve({ status: Number(res.statusCode), value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject }); } catch (error) { reject(error); } }); }); req.once("error", reject); req.end(data); }); }
function noAuth(url: string): Promise<number> { return new Promise((resolve, reject) => { const req = request(url, (res) => { res.resume(); res.on("end", () => resolve(Number(res.statusCode))); }); req.once("error", reject); req.end(); }); }

test("Supervisor cleans its exclusively created partial lock and permits explicit retry", async () => {
  const f = await fixture("partial-lock"); const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  const failure = Object.assign(new Error("partial lock write failed"), { code: "EEXIST" });
  let handle: any;
  const port = {
    open: async () => {
      handle = await fs.open(lock, "wx", 0o600);
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async () => { await write("{partial"); throw failure; };
      return handle;
    },
    lstat: fs.lstat,
    unlink: fs.unlink,
  };
  try {
    await assert.rejects(new LocalSupervisor(f.service, f.paths, { fs: port }).start(), (error) => error === failure);
    assert.equal(handle?.fd, -1); await assert.rejects(readFile(lock), { code: "ENOENT" });
    await assert.rejects(readFile(join(f.paths.runtimeDir, "supervisor.json")), { code: "ENOENT" });
    const retried = new LocalSupervisor(f.service, f.paths);
    assert.equal((await retried.start()).status, "running"); await retried.close();
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor preserves lock write and close failures without publishing a listener", async () => {
  const f = await fixture("lock-close-failure"); const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  const writeError = new Error("write failed"); const closeError = new Error("close failed");
  try {
    for (const failWrite of [false, true]) {
      const port = { open: async () => {
        const handle = await fs.open(lock, "wx", 0o600); const close = handle.close.bind(handle);
        handle.close = async () => { await close(); throw closeError; };
        if (failWrite) handle.writeFile = async () => { throw writeError; };
        return handle;
      }, lstat: fs.lstat, unlink: fs.unlink };
      await assert.rejects(new LocalSupervisor(f.service, f.paths, { fs: port }).start(), (error) => {
        if (failWrite) { assert.ok(error instanceof AggregateError); assert.deepEqual(error.errors, [writeError, closeError]); }
        else assert.equal(error, closeError);
        return true;
      });
      await assert.rejects(readFile(lock), { code: "ENOENT" });
      await assert.rejects(readFile(join(f.paths.runtimeDir, "supervisor.json")), { code: "ENOENT" });
      await rm(lock, { force: true });
    }
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor lock cleanup preserves replacements and reports uncertain filesystem ownership", async () => {
  const f = await fixture("lock-cleanup-failure"); const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  const failure = new Error("write failed"); const cleanup = new Error("cleanup denied"); const statError = new Error("identity unavailable");
  try {
    for (const scenario of ["absent", "replaced", "device-changed", "lstat-denied", "unlink-denied", "identity-unavailable"]) {
      let created: any;
      const port = {
        open: async () => {
          created = await fs.open(lock, "wx", 0o600); const write = created.writeFile.bind(created);
          if (scenario === "identity-unavailable") created.stat = async () => { throw statError; };
          created.writeFile = async () => {
          await write("partial");
          if (scenario === "absent") await fs.unlink(lock);
          if (scenario === "replaced") { await fs.rename(lock, join(f.paths.runtimeDir, "retired-owned-lock")); await fs.writeFile(lock, "other-owner"); }
          throw failure;
          };
          return created;
        },
        lstat: async (path: Parameters<typeof fs.lstat>[0]) => {
          if (scenario === "lstat-denied") throw cleanup;
          const identity = await fs.lstat(path); if (scenario === "device-changed") identity.dev += 1; return identity;
        },
        unlink: async (path: Parameters<typeof fs.unlink>[0]) => { if (scenario === "unlink-denied") throw cleanup; return fs.unlink(path); },
      };
      await assert.rejects(new LocalSupervisor(f.service, f.paths, { fs: port }).start(), (error) => {
        if (scenario === "absent") assert.equal(error, failure);
        else if (scenario === "identity-unavailable") {
          assert.ok(error instanceof Error); assert.match(error.message, /reconciliation/); assert.equal(error.cause, statError);
        } else {
          assert.ok(error instanceof AggregateError); assert.match(error.message, /reconciliation/); assert.equal(error.errors[0], failure);
          if (scenario === "replaced" || scenario === "device-changed") assert.match(String(error.errors[1]), /identity changed/);
          else assert.equal(error.errors[1], cleanup);
        }
        return true;
      });
      assert.equal(created?.fd, -1);
      if (scenario === "absent") await assert.rejects(readFile(lock), { code: "ENOENT" });
      else assert.equal(await readFile(lock, "utf8"), scenario === "replaced" ? "other-owner" : scenario === "identity-unavailable" ? "" : "partial");
      await assert.rejects(readFile(join(f.paths.runtimeDir, "supervisor.json")), { code: "ENOENT" });
      await rm(lock, { force: true });
    }
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("local Supervisor owns Host processes across authenticated client calls", async () => {
  const f = await fixture("lifecycle"); const supervisor = new LocalSupervisor(f.service, f.paths, { heartbeatMs: 20 });
  try {
    await assert.rejects(supervisor.start(-1), /port/); await assert.rejects(supervisor.startOrReuse(-1), /port/); const owned = await supervisor.startOrReuse(0); assert.equal(owned.owned, true); const state = owned.state; await assert.rejects(supervisor.start(0), /already/);
    const reused = await new LocalSupervisor(f.service, f.paths).startOrReuse(0); assert.equal(reused.owned, false); assert.equal(reused.state.url, state.url);
    const client = new SupervisorClient(f.paths); const health = await client.status(); assert.equal(health.status, "ok"); assert.equal(health.owner_id, f.service.hostRuns.ownerId); await new Promise((resolve) => setTimeout(resolve, 25));
    const task = f.service.taskOpen({ title: "supervised", goal: "run" }).task as JsonObject; f.service.codexDispatchPrepare({ dispatch_id: "dispatch", task_id: task.id, workspace: f.root, prompt: "inspect" });
    f.service.codexHost.executor = (execution) => new Promise((resolve) => execution.signal?.addEventListener("abort", () => resolve({ exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, cancelled: true, outputLimited: false }), { once: true }));
    const started = await client.call("POST", "/runs/start", { run_id: "run", host: "codex-cli", dispatch_id: "dispatch", prompt: "inspect" }); assert.equal((started.run as JsonObject).owner_id, f.service.hostRuns.ownerId);
    assert.equal((await client.call("GET", "/runs/run")).active, true); await client.call("POST", "/runs/run/cancel", { reason: "user" }); await f.service.hostRuns.wait("run"); assert.equal(((await client.call("GET", "/runs/run")).run as JsonObject).status, "cancelled");
    assert.equal((await raw(String(state.url) + "/health", "GET", "wrong", "{}")).status, 401); assert.equal((await raw(String(state.url) + "/health", "GET", supervisor.ownerId.slice(0, -1) + "x", "{}")).status, 401); assert.equal(await noAuth(String(state.url) + "/health"), 401); assert.equal((await raw(String(state.url) + "/missing", "GET", supervisor.ownerId, "{}")).status, 404); await assert.rejects(client.call("GET", "/missing"), /Not found/);
    assert.equal((await raw(String(state.url) + "/runs/start", "POST", supervisor.ownerId, "bad-json")).status, 400); assert.equal((await raw(String(state.url) + "/runs/start", "POST", supervisor.ownerId, "[]")).status, 422); assert.equal((await raw(String(state.url) + "/runs/start", "POST", supervisor.ownerId, "null")).status, 422); assert.equal((await raw(String(state.url) + "/runs/start", "POST", supervisor.ownerId, "")).status, 422);
    try {
      assert.equal((await raw(String(state.url) + "/runs/start", "POST", supervisor.ownerId, `{"x":"${"a".repeat(300_000)}"}`)).status, 413);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "EPIPE");
    }
  } finally { await supervisor.close(); assert.equal((JSON.parse(await readFile(join(f.paths.runtimeDir, "supervisor.json"), "utf8")) as JsonObject).status, "stopped"); await assert.rejects(new SupervisorClient(f.paths).status(), /not running/); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor quarantines an unparsable lock instead of failing forever", async () => {
  // A crash mid-write left `supervisor.lock.json` as 151 NUL bytes on 2026-12-07.
  // JSON.parse threw, the MCP `.catch` reported "failed to start", and the server
  // could not boot again until a human deleted the file. An unreadable lock has no
  // owner to honour, so it must be quarantined like a dead owner.
  const f = await fixture("corrupt-lock"); const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  try {
    await writeFile(lock, Buffer.alloc(151, 0));
    const supervisor = new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false });
    assert.equal((await supervisor.start(0)).status, "running");
    await supervisor.close();
    const recovered = (await readdir(f.paths.runtimeDir)).filter((name) => name.startsWith("supervisor.lock.recovered."));
    assert.equal(recovered.length, 1, "the corrupt lock is preserved for inspection, not silently deleted");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor reclaims only a dead same-host owner and recovers its runs", async () => {
  const f = await fixture("recovery");
  try {
    await writeFile(join(f.paths.runtimeDir, "supervisor.lock.json"), JSON.stringify({ pid: 999, host: "test-host", owner_id: "old-owner", heartbeat_at: "2000-01-01T00:00:00Z" }));
    f.store.create("host_run", "old-run", { owner_id: "old-owner", status: "running", cancel_requested: false }); f.store.create("host_run", "other-run", { owner_id: "other-owner", status: "running", cancel_requested: false });
    const supervisor = new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false }); await supervisor.start(0);
    assert.equal(f.store.get("host_run", "old-run").status, "interrupted"); assert.equal(f.store.get("host_run", "other-run").status, "running"); await supervisor.close();
    await writeFile(join(f.paths.runtimeDir, "supervisor.lock.json"), JSON.stringify({ pid: 999, host: "other-host", owner_id: "foreign", heartbeat_at: "2000-01-01T00:00:00Z" }));
    await assert.rejects(new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false }).start(0), /already running/);
    await writeFile(join(f.paths.runtimeDir, "supervisor.lock.json"), JSON.stringify({ pid: 999, host: "test-host", owner_id: "live", heartbeat_at: "2000-01-01T00:00:00Z" }));
    await assert.rejects(new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => true }).start(0), /already running/);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor recovery treats previous owner identities as data rather than file paths", async () => {
  const f = await fixture("opaque-owner");
  const supervisor = new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false });
  try {
    const owners = ["../../outside/owner", "C:\\private\\owner\u0000", "x".repeat(1024)];
    for (const [index, ownerId] of owners.entries()) {
      const owner = { pid: 999, host: "test-host", owner_id: ownerId, heartbeat_at: "2000-01-01T00:00:00Z" };
      await writeFile(join(f.paths.runtimeDir, "supervisor.lock.json"), JSON.stringify(owner));
      f.store.create("host_run", `opaque-${index}`, { owner_id: ownerId, status: "running", cancel_requested: false });
      await supervisor.start();
      assert.equal(f.store.get("host_run", `opaque-${index}`).status, "interrupted");
      const digest = createHash("sha256").update(ownerId).digest("hex");
      const archives = (await readdir(f.paths.runtimeDir)).filter((name) => name.endsWith(`.${digest}.json`));
      assert.equal(archives.length, 1);
      assert.match(archives[0], /^supervisor\.lock\.recovered\.\d+\.[a-f0-9]{64}\.json$/);
      assert.deepEqual(JSON.parse(await readFile(join(f.paths.runtimeDir, archives[0]), "utf8")), owner);
      await supervisor.close();
    }
    assert.equal((await readdir(f.paths.runtimeDir)).filter((name) => name.startsWith("supervisor.lock.recovered.")).length, owners.length);
  } finally { await supervisor.close().catch(() => undefined); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor client rejects unsafe or unreachable saved endpoints and owner mismatch", async () => {
  const f = await fixture("client");
  try {
    assert.throws(() => new LocalSupervisor(f.service, f.paths, { ownerId: "wrong" }), /owner/); assert.throws(() => new LocalSupervisor(f.service, f.paths, { heartbeatMs: 1 }), /heartbeatMs/);
    const unused = new LocalSupervisor(f.service, f.paths); assert.equal(unused.isProcessAlive(process.pid), true); assert.equal(unused.isProcessAlive(2_147_483_647), false); assert.equal(unused.isProcessAlive(Number.NaN), true); await unused.close();
    await atomicPrivateJson(join(f.paths.runtimeDir, "supervisor.json"), { status: "running", url: "https://example.com", owner_id: "x" }); await assert.rejects(new SupervisorClient(f.paths).status(), /unsafe/); await atomicPrivateJson(join(f.paths.runtimeDir, "supervisor.json"), { status: "running", url: "https://127.0.0.1", owner_id: "x" }); await assert.rejects(new SupervisorClient(f.paths).status(), /unsafe/);
    await atomicPrivateJson(join(f.paths.runtimeDir, "supervisor.json"), { status: "running", url: "http://127.0.0.1:1", owner_id: "x" }); await assert.rejects(new SupervisorClient(f.paths).status());
    const invalid = createServer((_request, response) => response.end("not-json")); await new Promise<void>((resolve) => invalid.listen(0, "127.0.0.1", resolve)); const address = invalid.address(); await atomicPrivateJson(join(f.paths.runtimeDir, "supervisor.json"), { status: "running", url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, owner_id: "x" }); await assert.rejects(new SupervisorClient(f.paths).status(), /JSON/); await new Promise<void>((resolve) => invalid.close(() => resolve()));
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor detects lock races and propagates filesystem failures", async () => {
  const f = await fixture("lock-races"); const supervisor = new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false }); const privateApi = supervisor as unknown as { acquire(retry?: boolean): Promise<string | null>; heartbeat(): Promise<void>; release(): Promise<void> };
  try {
    assert.doesNotThrow(() => assertSupervisorOwner("same", "same")); assert.throws(() => assertSupervisorOwner("one", "two"), /changed/);
    await writeFile(join(f.paths.runtimeDir, "supervisor.lock.json"), JSON.stringify({ pid: 1, host: "test-host", owner_id: "existing" })); await assert.rejects(privateApi.acquire(false), /changed/);
    await writeFile(join(f.paths.runtimeDir, "supervisor.lock.json"), JSON.stringify({ pid: 1, host: "test-host", owner_id: "wrong" })); await assert.rejects(privateApi.heartbeat(), /ownership/); await assert.rejects(privateApi.release(), /ownership/);
    await unlink(join(f.paths.runtimeDir, "supervisor.lock.json")); await rm(f.paths.runtimeDir, { recursive: true, force: true }); await assert.rejects(privateApi.acquire(), /ENOENT|no such file/i);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor releases its lock when loopback listen fails and tolerates an already removed own lock", async () => {
  const a = await fixture("port-a"); const b = await fixture("port-b"); const first = new LocalSupervisor(a.service, a.paths);
  try {
    const state = await first.start(0); const port = Number(new URL(String(state.url)).port); await assert.rejects(new LocalSupervisor(b.service, b.paths).start(port));
    assert.equal(await readFile(join(b.paths.runtimeDir, "supervisor.lock.json"), "utf8").then(() => true).catch(() => false), false);
    await unlink(join(a.paths.runtimeDir, "supervisor.lock.json")); await first.close();
  } finally { a.store.close(); b.store.close(); await rm(a.root, { recursive: true, force: true }); await rm(b.root, { recursive: true, force: true }); }
});

test("Supervisor client cannot send its token to a URL selected through the request path", async () => {
  const f = await fixture("url-binding"); let unexpected = 0;
  const other = createServer((_request, response) => { unexpected += 1; response.end("{}"); });
  const supervisor = new LocalSupervisor(f.service, f.paths);
  try {
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const address = other.address(); assert.ok(address && typeof address === "object");
    await supervisor.start(); const client = new SupervisorClient(f.paths);
    for (const path of [`http://127.0.0.1:${address.port}/health`, `//127.0.0.1:${address.port}/health`, `/\\127.0.0.1:${address.port}/health`]) {
      await assert.rejects(client.call("GET", path), /unsafe endpoint/);
    }
    assert.equal(unexpected, 0); assert.equal((await client.status()).status, "ok");
    const state = JSON.parse(await readFile(join(f.paths.runtimeDir, "supervisor.json"), "utf8")) as JsonObject;
    const base = new URL(String(state.url));
    for (const credentials of ["name@", ":password@"]) {
      await assert.rejects(client.call("GET", `http://${credentials}${base.host}/health`), /unsafe endpoint/);
    }
  } finally { await supervisor.close(); await new Promise<void>((resolve) => other.close(() => resolve())); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor client rejects oversized, truncated and non-object responses", async () => {
  const f = await fixture("response-bounds");
  const server = createServer((request, response) => {
    if (request.url === "/oversized") response.end(JSON.stringify({ value: "a".repeat(256 * 1024) }));
    else if (request.url === "/truncated") { response.writeHead(200, { "content-length": "100" }); response.write("{"); setImmediate(() => response.destroy()); }
    else response.end(request.url === "/array" ? "[]" : request.url === "/scalar" ? "1" : "null");
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    await atomicPrivateJson(join(f.paths.runtimeDir, "supervisor.json"), { status: "running", url: `http://127.0.0.1:${address.port}`, owner_id: "test-token" });
    const client = new SupervisorClient(f.paths);
    await assert.rejects(client.call("GET", "/oversized"), /exceeds/);
    await assert.rejects(client.call("GET", "/truncated"), /aborted|reset|closed/i);
    for (const path of ["/array", "/null", "/scalar"]) await assert.rejects(client.call("GET", path), /object/);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor client has a wall-clock deadline for a peer that never finishes", async () => {
  const f = await fixture("deadline");
  const server = createServer((_request, response) => { response.writeHead(200); response.write("{"); });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    await atomicPrivateJson(join(f.paths.runtimeDir, "supervisor.json"), { status: "running", url: `http://127.0.0.1:${address.port}`, owner_id: "test-token" });
    await assert.rejects(new SupervisorClient(f.paths).status(), /timed out/);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor startup releases its new lock when recovering previous runs fails", async () => {
  const f = await fixture("recovery-failure");
  const supervisor = new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false });
  const lock = join(f.paths.runtimeDir, "supervisor.lock.json"); const original = f.service.hostRunRecover;
  try {
    await writeFile(lock, JSON.stringify({ pid: 999, host: "test-host", owner_id: "old-owner" }));
    const failure = new Error("recovery unavailable"); f.service.hostRunRecover = () => { throw failure; };
    await assert.rejects(supervisor.start(), (error) => error === failure);
    await assert.rejects(readFile(lock), { code: "ENOENT" });
    f.service.hostRunRecover = original;
    assert.equal((await supervisor.start()).status, "running");
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor startup closes its listener when publishing state fails and can restart", async () => {
  const f = await fixture("publish-failure"); const supervisor = new LocalSupervisor(f.service, f.paths);
  const statePath = join(f.paths.runtimeDir, "supervisor.json");
  const reservation = createServer(); await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const address = reservation.address(); assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  try {
    await mkdir(statePath);
    await assert.rejects(supervisor.start(address.port), /EISDIR|EPERM|EEXIST/);
    await assert.rejects(noAuth(`http://127.0.0.1:${address.port}/health`), /ECONNREFUSED/);
    await assert.rejects(readFile(join(f.paths.runtimeDir, "supervisor.lock.json")), { code: "ENOENT" });
    await rm(statePath, { recursive: true });
    assert.equal((await supervisor.start(address.port)).status, "running");
  } finally { await rm(statePath, { recursive: true, force: true }); await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor startup preserves both failure causes and never removes a replacement owner lock", async () => {
  const f = await fixture("cleanup-failure"); const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  const supervisor = new LocalSupervisor(f.service, f.paths, { host: "test-host", isProcessAlive: () => false });
  try {
    await writeFile(lock, JSON.stringify({ pid: 999, host: "test-host", owner_id: "old-owner" }));
    const original = new Error("recovery failed");
    f.service.hostRunRecover = () => { writeFileSync(lock, JSON.stringify({ owner_id: "replacement" })); throw original; };
    await assert.rejects(supervisor.start(), (error) => {
      assert.ok(error instanceof AggregateError); assert.match(error.message, /reconciliation/);
      assert.equal(error.errors[0], original); assert.match(String(error.errors[1]), /ownership changed/); return true;
    });
    assert.deepEqual(JSON.parse(await readFile(lock, "utf8")), { owner_id: "replacement" });
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor startup closes a published endpoint when its first heartbeat fails", async () => {
  const f = await fixture("heartbeat-start-failure"); const supervisor = new LocalSupervisor(f.service, f.paths);
  const internal = supervisor as unknown as { heartbeat(): Promise<void> }; const heartbeat = internal.heartbeat;
  try {
    const failure = new Error("heartbeat unavailable"); internal.heartbeat = async () => { throw failure; };
    await assert.rejects(supervisor.start(), (error) => error === failure);
    const state = JSON.parse(await readFile(join(f.paths.runtimeDir, "supervisor.json"), "utf8")) as JsonObject;
    await assert.rejects(noAuth(`${state.url}/health`), /ECONNREFUSED/);
    await assert.rejects(readFile(join(f.paths.runtimeDir, "supervisor.lock.json")), { code: "ENOENT" });
    internal.heartbeat = heartbeat; assert.equal((await supervisor.start()).status, "running");
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor closes its endpoint after a scheduled heartbeat fails and reports handoff", async (t) => {
  const f = await fixture("heartbeat-failure"); const supervisor = new LocalSupervisor(f.service, f.paths, { heartbeatMs: 5 });
  const internal = supervisor as unknown as { heartbeat(): Promise<void> }; const heartbeat = internal.heartbeat;
  try {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const state = await supervisor.start(); let calls = 0;
    const failure = "non-error failure";
    internal.heartbeat = async () => { calls += 1; throw failure; };
    t.mock.timers.tick(15);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await assert.rejects(noAuth(`${state.url}/health`), /ECONNREFUSED/);
    assert.equal(calls, 1);
    await assert.rejects(supervisor.close(), (error) => { assert.ok(error instanceof Error); assert.equal(error.cause, failure); return true; });
    await assert.rejects(readFile(join(f.paths.runtimeDir, "supervisor.lock.json")), { code: "ENOENT" });
    const stopped = JSON.parse(await readFile(join(f.paths.runtimeDir, "supervisor.json"), "utf8"));
    assert.equal(stopped.status, "stopped"); assert.equal(stopped.handoff_required, true); assert.equal(JSON.stringify(stopped).includes(failure), false);
    internal.heartbeat = heartbeat;
    await supervisor.start(); await supervisor.close();
  } finally { t.mock.timers.reset(); await supervisor.close().catch(() => undefined); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor waits for an in-flight heartbeat on close without queueing more work", async (t) => {
  const f = await fixture("heartbeat-pending"); const supervisor = new LocalSupervisor(f.service, f.paths, { heartbeatMs: 5 });
  const internal = supervisor as unknown as { heartbeat(): Promise<void> };
  let finish!: () => void; const pending = new Promise<void>((resolve) => { finish = resolve; });
  try {
    t.mock.timers.enable({ apis: ["setInterval"] }); await supervisor.start(); let calls = 0;
    internal.heartbeat = async () => { calls += 1; await pending; };
    t.mock.timers.tick(50); assert.equal(calls, 1);
    let closed = false; const closing = supervisor.close().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve)); assert.equal(closed, false);
    finish(); await closing; t.mock.timers.tick(50); assert.equal(calls, 1);
    const stopped = JSON.parse(await readFile(join(f.paths.runtimeDir, "supervisor.json"), "utf8")); assert.equal(stopped.handoff_required, false);
  } finally { finish(); t.mock.timers.reset(); await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor still closes its socket when owner drift prevents cleanup", async (t) => {
  const f = await fixture("heartbeat-owner-drift"); const supervisor = new LocalSupervisor(f.service, f.paths, { heartbeatMs: 5 });
  const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  try {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let state = await supervisor.start(); await writeFile(lock, JSON.stringify({ owner_id: "replacement" }));
    await assert.rejects(supervisor.close(), /ownership changed/);
    await assert.rejects(noAuth(`${state.url}/health`), /ECONNREFUSED/);
    // Restore only this fixture's lock so the second scenario can start.
    await writeFile(lock, JSON.stringify({ owner_id: supervisor.ownerId })); await supervisor.close();
    state = await supervisor.start(); await writeFile(lock, JSON.stringify({ owner_id: "replacement" }));
    t.mock.timers.tick(5);
    await assert.rejects(supervisor.close(), (error) => {
      assert.ok(error instanceof AggregateError); assert.match(String(error.errors[0]), /heartbeat failed/); assert.match(String(error.errors[1]), /ownership changed/); return true;
    });
    await assert.rejects(noAuth(`${state.url}/health`), /ECONNREFUSED/);
    assert.equal(JSON.parse(await readFile(lock, "utf8")).owner_id, "replacement");
  } finally { t.mock.timers.reset(); await supervisor.close().catch(() => undefined); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor keeps scoped Context values only in memory with bounded lifetime", async () => {
  const f = await fixture("context-memory");
  const supervisor = new LocalSupervisor(f.service, f.paths);
  await assert.rejects(new SupervisorClient(f.paths).status(), /Supervisor is unavailable/u);
  const session = "codex--" + "a".repeat(64);
  const other = "codex--" + "b".repeat(64);
  try {
    await supervisor.start();
    const client = new SupervisorClient(f.paths);
    assert.deepEqual(await client.contextPut({ session_key: session, key: "resume", value: { text: "work" }, ttl_ms: 10000 }), { status: "stored" });
    assert.deepEqual(await client.contextGet({ session_key: session, key: "resume" }), { status: "available", value: { text: "work" } });
    assert.deepEqual(await client.contextGet({ session_key: other, key: "resume" }), { status: "unavailable" });
    await assert.rejects(client.contextPut({ session_key: session, key: "bad", value: {}, ttl_ms: 0 }), /TTL/u);
    await assert.rejects(client.contextGet({ session_key: "bad", key: "resume" }), /session key/u);
    assert.deepEqual(await client.contextPurge({ session_key: session, all: true }), { removed: 1 });
    assert.deepEqual(await client.contextGet({ session_key: session, key: "resume" }), { status: "unavailable" });
    await client.contextPut({ session_key: session, key: "expires", value: {}, ttl_ms: 1 });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(await client.contextGet({ session_key: session, key: "expires" }), { status: "unavailable" });
    await client.contextPut({ session_key: session, key: "resume", value: {}, ttl_ms: 10000 });
    await supervisor.close();
    await supervisor.start();
    assert.deepEqual(await client.contextGet({ session_key: session, key: "resume" }), { status: "unavailable" });
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("session end fences concurrent and late Context writes without affecting other sessions", async () => {
  const f = await fixture("context-session-fence");
  const supervisor = new LocalSupervisor(f.service, f.paths);
  await supervisor.start();
  const client = new SupervisorClient(f.paths), session = `codex--${"a".repeat(64)}`, other = `codex--${"b".repeat(64)}`;
  const value = { task: "work" };
  try {
    await client.contextPut({ session_key: other, key: "goal", value, ttl_ms: 10000 });
    await Promise.allSettled([
      client.contextPut({ session_key: session, key: "goal", value, ttl_ms: 10000 }),
      client.contextEnd({ session_key: session }),
    ]);
    assert.equal((await client.contextGet({ session_key: session, key: "goal" })).status, "unavailable");
    await assert.rejects(client.contextPut({ session_key: session, key: "late", value, ttl_ms: 10000 }), /SESSION_ARCHIVED/u);
    assert.equal((await client.contextGet({ session_key: other, key: "goal" })).status, "available");
    await client.contextStart({ session_key: session });
    await client.contextPut({ session_key: session, key: "new", value, ttl_ms: 10000 });
    assert.equal((await client.contextGet({ session_key: session, key: "new" })).status, "available");
    // Host supplies no lifecycle generation: after an identical session ID is
    // restarted, a delayed old writer is indistinguishable from a new writer.
    await client.contextPut({ session_key: session, key: "late", value, ttl_ms: 10000 });
    assert.equal((await client.contextGet({ session_key: session, key: "late" })).status, "available");
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Context memory rejects malformed and conflicting operations without changing entries", async () => {
  const f = await fixture("context-validation"), supervisor = new LocalSupervisor(f.service, f.paths);
  await supervisor.start();
  const client = new SupervisorClient(f.paths), session = `codex--${"c".repeat(64)}`;
  try {
    await assert.rejects(client.contextGet({ session_key: session, key: "" }), /key is invalid/u);
    await assert.rejects(client.contextPurge({ session_key: session, prefix: 42 }), /prefix is invalid/u);
    await assert.rejects(client.contextPurge({ session_key: session }), /requires a key, prefix, or explicit all/u);
    await assert.rejects(client.contextPut({ session_key: session, key: "bad", value: [], ttl_ms: 1 }), /value must be an object/u);
    await assert.rejects(client.call("POST", "/context/other", { session_key: session, key: "bad" }), /operation is invalid/u);
    const item = { session_id: "s", session_host: "codex", source: "docs", identity_digest: "same", expires_at: "future" };
    await client.contextPut({ session_key: session, key: "index:item", value: item, ttl_ms: 60000 });
    await assert.rejects(client.contextPut({ session_key: session, key: "index:item", value: { ...item, source: "other" }, ttl_ms: 60000 }), /scope mismatch/u);
    await assert.rejects(client.contextPurge({ session_key: session, key: "index:item", source: "other" }), /scope mismatch/u);
    assert.deepEqual(await client.contextPurge({ session_key: session, key: "index:item", expected_expires_at: "past" }), { removed: 0, changed: true });
    assert.deepEqual((await client.contextGet({ session_key: session, key: "index:item" })).value, item);
    await client.contextPut({ session_key: session, key: "goal:one", value: { goal: "a" }, ttl_ms: 60000 });
    await assert.rejects(client.contextPut({ session_key: session, key: "goal:one", value: { goal: "b" }, ttl_ms: 60000 }), /idempotency conflict/u);
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("learning snapshots reject malformed manifests, missing chunks, invalid lifetimes and ended sessions", async () => {
  const f = await fixture("snapshot-validation"), supervisor = new LocalSupervisor(f.service, f.paths);
  await supervisor.start();
  const client = new SupervisorClient(f.paths), session = `codex--${"e".repeat(64)}`;
  const key = `learning-index:${"a".repeat(24)}:manifest`, generation = "a".repeat(36);
  const manifest = { generation, count: 1, digest: "digest" };
  try {
    await assert.rejects(client.contextSnapshotGet({ session_key: session, key: "invalid" }), /snapshot key is invalid/u);
    assert.equal((await client.contextSnapshotGet({ session_key: session, key })).status, "unavailable");
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: null, ttl_ms: 1000 }), /manifest is invalid/u);
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: { ...manifest, digest: null }, ttl_ms: 1000 }), /manifest is invalid/u);
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: manifest, ttl_ms: 1000 }), /snapshot is unavailable/u);
    await client.contextPut({ session_key: session, key: `learning-index:${"a".repeat(24)}:${generation}:0`, value: { data: "body" }, ttl_ms: 1000 });
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: manifest, ttl_ms: 0 }), /TTL is invalid/u);
    const largeGeneration = "b".repeat(36), prefix = `learning-index:${"a".repeat(24)}:${largeGeneration}:`;
    for (let index = 0; index < 7; index++) await client.contextPut({ session_key: session, key: `${prefix}${index}`, value: { data: "x".repeat(950_000) }, ttl_ms: 60_000 });
    const encoded = "x".repeat(2_850_000), snapshotDigest = `sha256:${createHash("sha256").update(JSON.stringify(encoded)).digest("hex")}`;
    await client.contextSnapshotPublish({ session_key: session, key, value: { generation: largeGeneration, count: 3, digest: snapshotDigest }, ttl_ms: 60_000 });
    assert.equal(String((await client.contextSnapshotGet({ session_key: session, key })).encoded).length, 2_850_000);
    assert.equal((await client.contextSnapshotAbort({ session_key: session, key, generation: largeGeneration })).status, "retained");
    assert.equal((await client.contextSnapshotAbort({ session_key: session, key, generation })).removed, 1);
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: manifest, ttl_ms: 1000 }), /snapshot is unavailable/u);
    await assert.rejects(client.contextSnapshotAbort({ session_key: session, key, generation: "invalid" }), /generation is invalid/u);
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: { generation: largeGeneration, count: 7, digest: "digest" }, ttl_ms: 60_000 }), /snapshot exceeds size limit/u);
    await client.contextEnd({ session_key: session });
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key, value: manifest, ttl_ms: 1000 }), /snapshot is unavailable|SESSION_ARCHIVED/u);
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Context memory bounds live entries and expired ended-session fences", async () => {
  const f = await fixture("context-capacity"), supervisor = new LocalSupervisor(f.service, f.paths);
  await supervisor.start();
  const client = new SupervisorClient(f.paths), session = `codex--${"d".repeat(64)}`;
  const originalNow = Date.now;
  try {
    for (let start = 0; start < 1000; start += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, offset) => client.contextPut({
        session_key: session, key: `entry-${start + offset}`, value: {}, ttl_ms: 60000,
      })));
    }
    await assert.rejects(client.contextPut({ session_key: session, key: "overflow", value: {}, ttl_ms: 60000 }), /capacity exceeded/u);
    await client.contextPurge({ session_key: session, key: "entry-0" });
    const generation = "a".repeat(36), prefix = `learning-index:${"a".repeat(24)}:`;
    await client.contextPut({ session_key: session, key: `${prefix}${generation}:0`, value: { data: "x" }, ttl_ms: 60_000 });
    await assert.rejects(client.contextSnapshotPublish({ session_key: session, key: `${prefix}manifest`, value: { generation, count: 1, digest: `sha256:${createHash("sha256").update(JSON.stringify("x")).digest("hex")}` }, ttl_ms: 60_000 }), /capacity exceeded/u);
    await client.contextPurge({ session_key: session, all: true });
    for (let start = 0; start < 1000; start += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, offset) => client.contextEnd({
        session_key: `codex--${(start + offset).toString(16).padStart(64, "0")}`,
      })));
    }
    await assert.rejects(client.contextEnd({ session_key: session }), /session capacity exceeded/u);
    Date.now = () => originalNow() + 86_400_001;
    assert.equal((await client.contextEnd({ session_key: session })).status, "ended");
  } finally { Date.now = originalNow; await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor atomically compares and updates volatile session values", async () => {
  const f = await fixture("context-cas"), supervisor = new LocalSupervisor(f.service, f.paths);
  const session = `codex--${"f".repeat(64)}`, client = new SupervisorClient(f.paths);
  try {
    await supervisor.start();
    const args = { session_key: session, key: "hook:test", ttl_ms: 10000 };
    assert.deepEqual(await client.contextPut({ ...args, expected_digest: null, value: { version: 1 } }), { status: "stored" });
    assert.deepEqual(await client.contextPut({ ...args, expected_digest: null, value: { version: 2 } }), { status: "changed" });
    const digest = createHash("sha256").update(JSON.stringify({ version: 1 })).digest("hex");
    const results = await Promise.all([2, 3].map(version => client.contextPut({ ...args, expected_digest: digest, value: { version } })));
    assert.deepEqual(results.map(item => item.status).sort(), ["changed", "stored"]);
    await assert.rejects(client.contextPut({ ...args, expected_digest: "invalid", value: {} }), /digest/u);
    await client.contextEnd({ session_key: session });
    await assert.rejects(client.contextPut({ ...args, expected_digest: null, value: {} }), /SESSION_ARCHIVED/u);
  } finally { await supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Supervisor recovers a renamed machine while protecting other machines and legacy locks", async () => {
  const f = await fixture("renamed-host");
  const lock = join(f.paths.runtimeDir, "supervisor.lock.json");
  const supervisor = new LocalSupervisor(f.service, f.paths, { host: "new-name", machineId: "machine-a", isProcessAlive: () => false });
  try {
    await writeFile(lock, JSON.stringify({ pid: 999, host: "old-name", machine_id: "machine-a", owner_id: "old" }));
    await supervisor.start();
    await supervisor.close();
    const live = new LocalSupervisor(f.service, f.paths, { host: "new-name", machineId: "machine-a", isProcessAlive: () => true });
    await writeFile(lock, JSON.stringify({ pid: 999, host: "old-name", machine_id: "machine-a", owner_id: "live" }));
    await assert.rejects(live.start(), /already running/);
    const unknown = new LocalSupervisor(f.service, f.paths, { host: "new-name", machineId: null, isProcessAlive: () => false });
    await assert.rejects(unknown.start(), /already running/);
    await writeFile(lock, JSON.stringify({ pid: 999, host: "new-name", machine_id: "machine-b", owner_id: "foreign" }));
    await assert.rejects(supervisor.start(), /already running/);
    await writeFile(lock, JSON.stringify({ pid: 999, host: "old-name", owner_id: "legacy" }));
    await assert.rejects(supervisor.start(), /already running/);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});
