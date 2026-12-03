import type { GovernanceRecord, JsonObject, SelfEvolutionStatus } from "./self-evolution/types.ts";
import { assertContentFree, projectGovernanceRecord } from "./self-evolution/governance-projection.ts";

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export interface GovernanceMetrics {
  readonly total: number;
  readonly by_status: Readonly<Record<SelfEvolutionStatus, number>>;
  readonly promotion_count: number;
  readonly confirmed_uses: number;
  readonly human_interventions: number;
  readonly unverified_promotions: number;
  readonly revocation_count: number;
  readonly average_revocation_latency_ms: number | null;
  readonly content_free: true;
}

function rows(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
}

function eventTime(record: GovernanceRecord, type: string): number | null {
  const times = rows(record.history)
    .filter(item => trimmed(item.type) === type)
    .map(item => Date.parse(trimmed(item.at)))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

export function buildGovernanceMetrics(records: readonly GovernanceRecord[]): GovernanceMetrics {
  const byStatus: Record<SelfEvolutionStatus, number> = {
    candidate: 0,
    project_current: 0,
    project_confirmed: 0,
    global_candidate: 0,
    global_canary: 0,
    global_current: 0,
    diagnostic: 0,
    degraded: 0,
    revoked: 0,
  };
  let promotionCount = 0;
  let confirmedUses = 0;
  let humanInterventions = 0;
  let unverifiedPromotions = 0;
  let revocationCount = 0;
  const revocationLatencies: number[] = [];

  for (const record of records) {
    const projection = projectGovernanceRecord(record);
    byStatus[record.status] += 1;
    promotionCount += record.promotion_refs.length;
    confirmedUses += projection.reuse_count;
    humanInterventions += projection.human_interventions;
    if (projection.unverified_promotion) unverifiedPromotions += 1;
    if (record.status === "revoked") {
      revocationCount += 1;
      const promotedAt = eventTime(record, "evaluation");
      const revokedAt = eventTime(record, "feedback.revoked");
      if (promotedAt !== null && revokedAt !== null && revokedAt >= promotedAt) {
        revocationLatencies.push(revokedAt - promotedAt);
      }
    }
  }

  const result: GovernanceMetrics = {
    total: records.length,
    by_status: byStatus,
    promotion_count: promotionCount,
    confirmed_uses: confirmedUses,
    human_interventions: humanInterventions,
    unverified_promotions: unverifiedPromotions,
    revocation_count: revocationCount,
    average_revocation_latency_ms: revocationLatencies.length
      ? Math.round(revocationLatencies.reduce((sum, value) => sum + value, 0) / revocationLatencies.length)
      : null,
    content_free: true,
  };
  assertContentFree(result);
  return result;
}
