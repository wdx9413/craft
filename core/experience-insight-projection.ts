import type { JsonObject } from "./infrastructure/store.ts";

/** Only bounded advisory prose is exposed; source records and ACL metadata stay internal. */
export function experienceInsightProjection(value: JsonObject): JsonObject {
  if (value.kind !== "experience_insight_candidate") return {};
  const result: JsonObject = { kind: "experience_insight_candidate", status: "待验证", executable: false, routeable: false };
  for (const [key, limit] of [["title", 120], ["applies_when", 1000], ["insight", 1000], ["uncertainty", 1000]] as const) {
    if (typeof value[key] === "string" && (value[key] as string).length <= limit) result[key] = value[key];
  }
  if (value.conflict_status === "unresolved" || value.conflict_status === "needs_revalidation" || value.conflict_status === "possible_conflict") result.conflict_status = value.conflict_status;
  if (value.conflict_clue && typeof value.conflict_clue === "object" && !Array.isArray(value.conflict_clue)) result.conflict_clue = value.conflict_clue;
  if (value.source_status === "current" || value.source_status === "caller_declared" || value.source_status === "unknown") result.source_status = value.source_status;
  return result;
}
