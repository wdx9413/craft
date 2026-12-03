import type { GovernanceRecord, JsonObject, SelfEvolutionStatus } from "./self-evolution/types.ts";
import { assertContentFree, projectGovernanceRecord } from "./self-evolution/governance-projection.ts";

export type InboxBucket = "candidate" | "current" | "diagnostic" | "revoked";

export interface InboxEntry {
  readonly id: string;
  readonly asset_kind: string;
  readonly status: SelfEvolutionStatus;
  readonly domain: string;
  readonly scenario_key: string;
  readonly content_digest: string;
  readonly version: number;
  readonly scope_envelope: JsonObject;
  readonly evidence_refs: readonly string[];
  readonly evaluation_refs: readonly string[];
  readonly promotion_count: number;
  readonly reuse_count: number;
  readonly last_feedback_at: string | null;
  readonly last_verified_at: string | null;
  readonly why_reused: readonly string[];
}

export interface GovernanceInbox {
  readonly buckets: Readonly<Record<InboxBucket, readonly InboxEntry[]>>;
  readonly totals: Readonly<Record<InboxBucket, number>>;
  readonly content_free: true;
}

export interface InboxInput {
  readonly project_ids?: readonly string[];
  readonly limit?: number;
  readonly include_global?: boolean;
}

function bucketOf(status: SelfEvolutionStatus): InboxBucket {
  if (status === "candidate") return "candidate";
  if (status === "revoked") return "revoked";
  if (status === "diagnostic" || status === "degraded") return "diagnostic";
  return "current";
}

function inScope(record: GovernanceRecord, projectIds: ReadonlySet<string>, includeGlobal: boolean): boolean {
  if (record.scope_envelope.visibility === "global") return includeGlobal;
  return (record.scope_envelope.project_ids ?? []).some(id => projectIds.has(id));
}

function entry(record: GovernanceRecord): InboxEntry {
  const projection = projectGovernanceRecord(record);
  return {
    id: record.id,
    asset_kind: record.asset_kind,
    status: record.status,
    domain: record.domain,
    scenario_key: record.scenario_key,
    content_digest: record.content_digest,
    version: record.version,
    scope_envelope: record.scope_envelope as unknown as JsonObject,
    evidence_refs: record.evidence_refs,
    evaluation_refs: record.evaluation_refs,
    promotion_count: record.promotion_refs.length,
    reuse_count: projection.reuse_count,
    last_feedback_at: projection.last_feedback_at,
    last_verified_at: projection.last_verified_at,
    why_reused: projection.reason_labels,
  };
}

export function buildGovernanceInbox(
  records: readonly GovernanceRecord[],
  input: InboxInput = {},
): GovernanceInbox {
  const limit = Math.max(0, Math.min(200, Math.floor(input.limit ?? 50)));
  const projectIds = new Set(input.project_ids ?? []);
  const buckets: Record<InboxBucket, InboxEntry[]> = {
    candidate: [], current: [], diagnostic: [], revoked: [],
  };
  for (const record of records) {
    if (!inScope(record, projectIds, input.include_global === true)) continue;
    const bucket = bucketOf(record.status);
    if (buckets[bucket].length >= limit) continue;
    buckets[bucket].push(entry(record));
  }
  const result: GovernanceInbox = {
    buckets,
    totals: {
      candidate: buckets.candidate.length,
      current: buckets.current.length,
      diagnostic: buckets.diagnostic.length,
      revoked: buckets.revoked.length,
    },
    content_free: true,
  };
  assertContentFree(result);
  for (const bucket of Object.values(result.buckets)) for (const item of bucket) assertContentFree(item);
  return result;
}
