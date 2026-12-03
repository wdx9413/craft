import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "./infrastructure/store.ts";
import { readLearningWorkerProgress } from "./learning-worker-progress.ts";

function processStatus(pid: number): "alive" | "not_running" | "unknown" {
  try { process.kill(pid, 0); return "alive"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "not_running" : "unknown"; }
}

/** A lock record does not by itself prove that its owner is alive. */
export function learningWorkerDiagnostic(runtimeDir: string, component: "knowledge" | "experience", runtimeVersion: string): JsonObject {
  try {
    const path = join(runtimeDir, `learning-worker-${component}.lock.json`), stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return { status: "unavailable" };
    const value = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    if (!value || !Number.isSafeInteger(value.pid) || Number(value.pid) < 1 || typeof value.owner_id !== "string" || !value.owner_id) return { status: "unavailable" };
    const version = typeof value.runtime_version === "string" && /^\d+\.\d+\.\d+$/u.test(value.runtime_version) ? value.runtime_version : null;
    const progress = readLearningWorkerProgress(runtimeDir, component, Number(value.pid));
    return { status: "owner_recorded", owner_pid: value.pid, owner_version: version,
      version_relation: version === null ? "unknown" : version === runtimeVersion ? "same" : "different", liveness: "unverified",
      owner_process_status: processStatus(Number(value.pid)), owner_identity_verified: false, ...(progress ? { recent_progress: progress } : {}) };
  } catch (error) {
    const progress = readLearningWorkerProgress(runtimeDir, component);
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_observed" : "unavailable", ...(progress ? { recent_progress: progress } : {}) };
  }
}
