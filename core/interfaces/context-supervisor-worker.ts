import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { presentStorageOwners } from "../infrastructure/owned-catalog.ts";
import { acquireLearningWorkerLocks } from "../infrastructure/learning-worker-lock.ts";
import { craftPaths, type CraftPaths } from "../infrastructure/paths.ts";
import { SupervisorClient } from "../infrastructure/supervisor-client.ts";

export const CONTEXT_SUPERVISOR_WORKER_FLAG = "--context-supervisor-worker";

export async function ensureHookSupervisor(paths: CraftPaths, entrypoint: string, recoveryTimeoutMs = 1_500): Promise<void> {
  const client = new SupervisorClient(paths);
  try { await client.status(250); return; }
  catch { /* A detached worker can recover an abandoned Supervisor lock. */ }
  const entry = resolve(entrypoint);
  const args = [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []), entry, CONTEXT_SUPERVISOR_WORKER_FLAG];
  const worker = spawn(process.execPath, args, {
    detached: true, stdio: "ignore",
    env: { ...process.env, CRAFT_DATA_DIR: paths.root, CRAFT_HOOK_MODE: "0" },
  });
  worker.on("error", () => {});
  worker.unref();

  const deadline = performance.now() + recoveryTimeoutMs;
  while (performance.now() < deadline) {
    await delay(50);
    try { await client.status(250); return; }
    catch { /* The worker or another MCP may still be publishing its endpoint. */ }
  }
  throw new Error("Craft Supervisor recovery did not become ready");
}

export async function runContextSupervisorWorker(): Promise<void> {
  const paths = craftPaths();
  const hasSharedStore = existsSync(paths.databaseFile) || existsSync(paths.legacyDatabaseFile);
  const { openSupervisorRuntime } = await import("./mcp/runtime.ts");
  const runtime = await openSupervisorRuntime(
    presentStorageOwners(paths.root).length > 0 || !hasSharedStore ? { ...process.env, CRAFT_STORAGE_OWNER: "runtime" }
      : { ...process.env, CRAFT_STORAGE_OWNER: undefined },
  );
  try {
    const release = await acquireLearningWorkerLocks(paths.runtimeDir, ["context-supervisor"]);
    if (!release) return;
    try {
      const { LocalSupervisor } = await import("./supervisor.ts");
      const supervisor = new LocalSupervisor(runtime.service, runtime.store.paths);
      const state = await supervisor.startOrReuse();
      if (!state.owned) return;
      await new Promise<void>(resolveStop => {
        const stop = () => {
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
          resolveStop();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      await supervisor.close();
    } finally { await release(); }
  } finally { runtime.close(); }
}
