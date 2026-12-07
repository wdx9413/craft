import type { GovernanceRecord, JsonObject, ScopeEnvelope } from "./types.ts";
import { hasCompleteSim } from "./governance.ts";

export type DreamingFindingType = "missing_sim" | "duplicate_digest" | "negative_feedback" | "stale" | "missing_markdown";

export interface DreamingFinding {
  readonly type: DreamingFindingType;
  readonly record_id: string;
  readonly severity: "info" | "review";
  readonly reason: string;
  readonly suggested_action: "review_sim" | "merge_or_revoke" | "review_feedback" | "refresh" | "attach_markdown";
}

export interface DreamingReport {
  readonly scope: ScopeEnvelope;
  readonly generated_at: string;
  readonly advisory_only: true;
  readonly content_free: true;
  readonly findings: readonly DreamingFinding[];
  readonly counts: Readonly<Record<DreamingFindingType, number>>;
}

export interface DreamingInput {
  readonly records: readonly GovernanceRecord[];
  readonly scope: ScopeEnvelope;
  readonly now?: string;
  readonly stale_after_days?: number;
}

const REUSABLE = new Set(["project_current", "project_confirmed", "global_current"]);

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

/**
 * Offline, advisory-only review. It never writes or promotes; callers must
 * turn any finding into an explicit governed action.
 */
export function buildDreamingReport(input: DreamingInput): DreamingReport {
  const now = Date.parse(input.now ?? new Date().toISOString());
  const staleDays = Math.max(1, Math.min(3650, Math.floor(input.stale_after_days ?? 30)));
  const findings: DreamingFinding[] = [];
  const byDigest = new Map<string, GovernanceRecord[]>();
  for (const record of input.records) {
    if (!REUSABLE.has(record.status)) continue;
    if (!hasCompleteSim(record)) {
      findings.push({ type: "missing_sim", record_id: record.id, severity: "review",
        reason: "routeable asset has no complete SIM handoff", suggested_action: "review_sim" });
    }
    if (!record.content_ref) {
      findings.push({ type: "missing_markdown", record_id: record.id, severity: "info",
        reason: "routeable asset has no human-readable Markdown content_ref", suggested_action: "attach_markdown" });
    }
    if (record.feedback.some(item => ["degraded", "revoked"].includes(text(item.status)))) {
      findings.push({ type: "negative_feedback", record_id: record.id, severity: "review",
        reason: "asset has degraded or revoked feedback", suggested_action: "review_feedback" });
    }
    const updated = Date.parse(record.updated_at);
    if (Number.isFinite(updated) && now - updated > staleDays * 86_400_000) {
      findings.push({ type: "stale", record_id: record.id, severity: "info",
        reason: `asset was not updated in ${staleDays} days`, suggested_action: "refresh" });
    }
    const group = byDigest.get(record.content_digest) ?? [];
    group.push(record);
    byDigest.set(record.content_digest, group);
  }
  for (const [digest, group] of byDigest) {
    if (group.length < 2) continue;
    for (const record of group) {
      findings.push({ type: "duplicate_digest", record_id: record.id, severity: "review",
        reason: `content digest ${digest.slice(0, 20)}… appears in ${group.length} routeable records`, suggested_action: "merge_or_revoke" });
    }
  }
  const counts: Record<DreamingFindingType, number> = { missing_sim: 0, duplicate_digest: 0, negative_feedback: 0, stale: 0, missing_markdown: 0 };
  for (const finding of findings) counts[finding.type] += 1;
  return {
    scope: input.scope,
    generated_at: new Date(now).toISOString(),
    advisory_only: true,
    content_free: true,
    findings,
    counts,
  };
}
