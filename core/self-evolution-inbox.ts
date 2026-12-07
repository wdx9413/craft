import type { GovernanceRecord, JsonObject, SelfEvolutionStatus } from "./self-evolution/types.ts";
import { assertContentFree, projectGovernanceRecord } from "./self-evolution/governance-projection.ts";

export type InboxBucket = "candidate" | "current" | "diagnostic" | "revoked";

/**
 * The metadata needed to open a human-readable Markdown body, without the body
 * itself. The filesystem path stays out of the projection; the view endpoint
 * resolves the body from the governance record instead.
 */
export interface InboxContentRef {
  readonly format: "markdown";
  readonly kind: "knowledge" | "memory" | "experience";
  readonly record_id: string;
  readonly version: number;
  readonly digest: string;
  readonly title?: string;
  readonly bytes?: number;
}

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
  readonly human_readable: boolean;
  readonly content_ref: InboxContentRef | null;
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

function inboxContentRef(value: unknown): InboxContentRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Record<string, unknown>;
  if (ref.format !== "markdown") return null;
  if (ref.kind !== "knowledge" && ref.kind !== "memory" && ref.kind !== "experience") return null;
  if (typeof ref.record_id !== "string" || !ref.record_id.trim()) return null;
  if (!Number.isSafeInteger(ref.version) || Number(ref.version) < 1) return null;
  if (typeof ref.digest !== "string" || !ref.digest.trim()) return null;
  return {
    format: "markdown",
    kind: ref.kind,
    record_id: ref.record_id,
    version: Number(ref.version),
    digest: ref.digest,
    ...(typeof ref.title === "string" ? { title: ref.title } : {}),
    ...(Number.isSafeInteger(ref.bytes) && Number(ref.bytes) >= 0 ? { bytes: Number(ref.bytes) } : {}),
  };
}

function entry(record: GovernanceRecord): InboxEntry {
  const projection = projectGovernanceRecord(record);
  const contentRef = inboxContentRef((record as unknown as JsonObject).content_ref);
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
    human_readable: contentRef !== null,
    content_ref: contentRef,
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
