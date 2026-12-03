import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { contextReadinessDoctor } from "../core/context-readiness-doctor.ts";
import { acquireLearningWorkerLocks } from "../core/infrastructure/learning-worker-lock.ts";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { recordLearningWorkerProgress } from "../core/learning-worker-progress.ts";

test("doctor distinguishes a live different-version lock and a released worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-mixed-worker-"));
  const store = await new CraftStore(craftPaths(root)).open();
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "0.0.1" });
    assert.ok(release);
    assert.equal(await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "9.9.9" }), null);
    const doctor = contextReadinessDoctor(store, {});
    const worker = (doctor.learning_workers as JsonObject).experience as JsonObject;
    assert.equal(worker.version_relation, "different");
    assert.equal(worker.owner_process_status, "alive");
    assert.equal(worker.owner_identity_verified, false);
    await release(); release = null;
    const after = ((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject);
    assert.equal(after.status, "not_observed");
    release = await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "9.9.9" });
    assert.ok(release);
  } finally {
    if (release) await release();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("separate old and new worker processes respect ownership until the old process exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-mixed-worker-process-"));
  const store = await new CraftStore(craftPaths(root)).open();
  const lockModule = pathToFileURL(join(process.cwd(), "core/infrastructure/learning-worker-lock.ts")).href;
  const script = `import { acquireLearningWorkerLocks } from ${JSON.stringify(lockModule)};
    const release = await acquireLearningWorkerLocks(process.argv[1], ["experience"], { runtime_version: "0.0.1" });
    if (!release) process.exit(2);
    process.stdout.write("ready\\n");
    process.stdin.resume();
    await new Promise(resolve => process.stdin.once("end", resolve));
    await release();`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, store.paths.runtimeDir], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const [chunk] = await once(child.stdout, "data");
    assert.equal(String(chunk), "ready\n");
    const worker = ((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject);
    assert.equal(worker.owner_pid, child.pid);
    assert.equal(worker.owner_process_status, "alive");
    assert.equal(worker.version_relation, "different");
    assert.equal(await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "9.9.9" }), null);
    const ended = once(child, "exit");
    child.stdin.end();
    assert.equal((await ended)[0], 0);
    const release = await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "9.9.9" });
    assert.ok(release);
    await release();
  } finally {
    if (child.exitCode === null) child.kill();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor marks a recorded owner process absent after its process exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-exited-worker-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(child, "exit");
    await writeFile(join(store.paths.runtimeDir, "learning-worker-experience.lock.json"),
      JSON.stringify({ pid: child.pid, owner_id: "exited-owner", runtime_version: "0.0.1" }));
    const worker = ((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject);
    assert.equal(worker.owner_process_status, "not_running");
    assert.equal(worker.liveness, "unverified");
    assert.equal(worker.owner_identity_verified, false);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor reports process availability as unknown when probing is denied", async t => {
  const root = await mkdtemp(join(tmpdir(), "craft-worker-probe-denied-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    await writeFile(join(store.paths.runtimeDir, "learning-worker-experience.lock.json"),
      JSON.stringify({ pid: process.pid, owner_id: "owner", runtime_version: "0.0.1" }));
    t.mock.method(process, "kill", () => { throw Object.assign(new Error("probe denied"), { code: "EPERM" }); });
    const worker = ((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject);
    assert.equal(worker.owner_process_status, "unknown");
    assert.equal(worker.owner_identity_verified, false);
  } finally {
    t.mock.restoreAll();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor reports content-free worker progress separately from lock ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-worker-progress-"));
  const store = await new CraftStore(craftPaths(root)).open();
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "0.0.1" });
    assert.ok(release);
    await recordLearningWorkerProgress(store.paths.runtimeDir, "experience", {
      insight_capture: { status: "skipped", task_goal: "private request" },
      recovery_capture: { status: "waiting_for_source", detail: "private source" },
      terminal_retry: { status: "failed", reason: "private failure" },
    });
    const doctor = contextReadinessDoctor(store, {});
    const worker = ((doctor.learning_workers as JsonObject).experience as JsonObject);
    const progress = worker.recent_progress as JsonObject;
    assert.equal(progress.recorded_pid_matches_lock, true);
    assert.deepEqual(progress.stages, { insight: "skipped", recovery: "waiting", terminal_retry: "failed" });
    assert.doesNotMatch(JSON.stringify(progress), /private/u);
    await release(); release = null;
    const after = ((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject);
    assert.equal(after.status, "not_observed");
    assert.equal((after.recent_progress as JsonObject).recorded_pid_matches_lock, false);
  } finally {
    if (release) await release();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a worker can recover a lock after its owning process terminates", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-worker-crash-"));
  const store = await new CraftStore(craftPaths(root)).open();
  const lockModule = pathToFileURL(join(process.cwd(), "core/infrastructure/learning-worker-lock.ts")).href;
  const script = `import { acquireLearningWorkerLocks } from ${JSON.stringify(lockModule)};
    const release = await acquireLearningWorkerLocks(process.argv[1], ["experience"], { runtime_version: "0.0.1" });
    if (!release) process.exit(2); process.stdout.write("ready\\n"); process.stdin.resume();`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, store.paths.runtimeDir], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    await once(child.stdout, "data");
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    const worker = ((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject);
    assert.equal(worker.owner_process_status, "not_running");
    const release = await acquireLearningWorkerLocks(store.paths.runtimeDir, ["experience"], { runtime_version: "9.9.9" });
    assert.ok(release);
    await release();
    assert.equal(((contextReadinessDoctor(store, {}).learning_workers as JsonObject).experience as JsonObject).status, "not_observed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
