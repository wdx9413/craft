import type { JsonObject } from "./infrastructure/store.ts";
import { readCodexExperienceCandidateTask } from "./codex-session-archive.ts";

export async function verifyInsightArchiveSource(source: JsonObject, scope: string, environment: NodeJS.ProcessEnv = process.env,
  read = readCodexExperienceCandidateTask): Promise<"current" | "changed" | "unavailable" | "unknown"> {
  if (source.related_sources !== undefined) {
    if (!Array.isArray(source.related_sources) || source.related_sources.length > 4) return "unknown";
    for (const related of source.related_sources) {
      if (!related || typeof related !== "object" || Array.isArray(related) || related.related_sources !== undefined) return "unknown";
      const status = await verifyInsightArchiveSource(related as JsonObject, scope, environment, read);
      if (status !== "current") return status;
    }
  }
  if (source.kind !== "verified_host_archive" || source.project_scope_id !== scope || typeof source.task_id !== "string"
    || typeof source.session_id !== "string" || typeof source.turn_id !== "string" || typeof source.source_digest !== "string") return "unknown";
  try {
    const result = await read(source.task_id, scope, {}, environment);
    if (result.status !== "ready") return result.reason === "task_source_digest_mismatch" ? "changed" : "unavailable";
    return result.project_scope_id === scope && result.task_id === source.task_id && result.session_id === source.session_id
      && result.turn_id === source.turn_id && result.source_ref === source.source_digest ? "current" : "changed";
  } catch { return "unknown"; }
}
