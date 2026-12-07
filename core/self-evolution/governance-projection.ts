import type { GovernanceRecord, JsonObject } from "./types.ts";

export interface GovernanceRecordProjection {
  readonly reuse_count: number;
  readonly human_interventions: number;
  readonly last_feedback_at: string | null;
  readonly last_verified_at: string | null;
  readonly unverified_promotion: boolean;
  readonly reason_labels: readonly string[];
}

const CONTENT_KEYS = new Set([
  "id", "asset_kind", "status", "domain", "scenario_key", "content_digest", "version",
  "scope_envelope", "evidence_refs", "evaluation_refs", "promotion_count", "reuse_count",
  "last_feedback_at", "last_verified_at", "why_reused", "reason_labels", "content_free",
  "total", "by_status", "promotion_count", "confirmed_uses", "human_interventions",
  "unverified_promotion", "unverified_promotions", "revocation_count", "average_revocation_latency_ms",
  "buckets", "totals", "passed", "checks", "evidence_source",
  "key", "actual", "expected",
  // A human-readable pointer is metadata, never the body. The view endpoint
  // resolves and reads the Markdown file; projections only carry this ref.
  "human_readable", "content_ref", "format", "kind", "record_id", "digest", "title", "bytes",
]);

export function assertContentFree(value: object): void {
  for (const key of Object.keys(value)) {
    if (!CONTENT_KEYS.has(key)) throw new Error(`content-free projection rejects field: ${key}`);
  }
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function rows(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function latestTime(rows: readonly JsonObject[], types: readonly string[]): string | null {
  const times = rows
    .filter(item => types.includes(trimmed(item.type)) || types.some(type => trimmed(item.type).startsWith(`${type}.`)))
    .map(item => trimmed(item.at))
    .filter(Boolean)
    .sort();
  return times.length ? times[times.length - 1]! : null;
}

function latestFeedbackTime(rows: readonly JsonObject[]): string | null {
  const times = rows.map(item => trimmed(item.at)).filter(Boolean).sort();
  return times.length ? times[times.length - 1]! : null;
}

export function projectGovernanceRecord(record: GovernanceRecord): GovernanceRecordProjection {
  const feedback = rows(record.feedback);
  const history = rows(record.history);
  const current = record.status === "project_current" || record.status === "project_confirmed";
  return {
    reuse_count: feedback.filter(item => trimmed(item.status) === "confirmed").length,
    human_interventions: feedback.filter(item => trimmed(item.actor) === "human" || trimmed(item.reason).startsWith("human:")).length,
    last_feedback_at: latestFeedbackTime(feedback),
    last_verified_at: latestTime(history, ["evaluation", "global_qualification"]),
    unverified_promotion: current && (record.evaluation_refs.length === 0 || !history.some(item => trimmed(item.type) === "evaluation")),
    reason_labels: [
      `status:${record.status}`,
      `scenario:${record.scenario_key}`,
      `scope:${record.scope_envelope.visibility}`,
    ],
  };
}
