import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicPrivateJson } from "./infrastructure/paths.ts";
import type { JsonObject } from "./infrastructure/store.ts";

type Component = "experience" | "knowledge";
type Stage = "idle" | "processed" | "skipped" | "waiting" | "failed" | "disabled" | "unknown";
const STAGES = new Set<Stage>(["idle", "processed", "skipped", "waiting", "failed", "disabled", "unknown"]);
const EXPERIENCE = { insight_capture: "insight", recovery_capture: "recovery", terminal_retry: "terminal_retry", tool_retry: "tool_retry" } as const;
const KNOWLEDGE = { task_candidates: "candidates", evaluation_cases: "evaluation", classification: "classification", session_adjudication: "adjudication" } as const;

function stage(value: unknown): Stage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown";
  const record = value as JsonObject;
  const status = record.status;
  if (record.failure_kind || status === "failed" || status === "invalid_model_output" || status === "sensitive_content_rejected") return "failed";
  if (typeof status === "string" && (status.startsWith("waiting_") || status === "blocked" || status === "unavailable" || status === "skipped_locked")) return "waiting";
  if (status === "disabled") return "disabled";
  if (status === "skipped" || record.skipped === true) return "skipped";
  if (typeof record.processed === "number" && record.processed > 0 || status === "candidate_saved" || status === "completed" || status === "already_recorded") return "processed";
  if (status === "idle" || status === "not_due") return "idle";
  return "unknown";
}

export async function recordLearningWorkerProgress(runtimeDir: string, component: Component, result: JsonObject): Promise<void> {
  const selected = component === "experience" ? result : result.knowledge;
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) return;
  const source = selected as JsonObject, stages: Record<string, Stage> = {};
  for (const [key, name] of Object.entries(component === "experience" ? EXPERIENCE : KNOWLEDGE)) {
    if (Object.hasOwn(source, key)) stages[name] = stage(source[key]);
  }
  await atomicPrivateJson(join(runtimeDir, `learning-worker-${component}.progress.json`), {
    schema: "craft.learning-worker-progress.v1", pid: process.pid, updated_at: new Date().toISOString(), stages,
  });
}

export function readLearningWorkerProgress(runtimeDir: string, component: Component, lockPid?: number): JsonObject | null {
  try {
    const path = join(runtimeDir, `learning-worker-${component}.progress.json`), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    const data = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    if (data.schema !== "craft.learning-worker-progress.v1" || !Number.isSafeInteger(data.pid) || Number(data.pid) < 1
      || typeof data.updated_at !== "string" || !Number.isFinite(Date.parse(data.updated_at)) || !data.stages || typeof data.stages !== "object" || Array.isArray(data.stages)) return null;
    const allowed = new Set(Object.values(component === "experience" ? EXPERIENCE : KNOWLEDGE));
    const stages: Record<string, Stage> = {};
    for (const [key, value] of Object.entries(data.stages as JsonObject)) {
      if (allowed.has(key as never) && typeof value === "string" && STAGES.has(value as Stage)) stages[key] = value as Stage;
    }
    return { updated_at: data.updated_at, stages, recorded_pid_matches_lock: lockPid !== undefined && data.pid === lockPid,
      owner_identity_verified: false };
  } catch { return null; }
}
