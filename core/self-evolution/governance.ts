import { createHash } from "node:crypto";
import type {
  AssetKind,
  AssetRef,
  FeedbackStatus,
  GovernanceRecord,
  JsonObject,
  ScopeEnvelope,
  SelfEvolutionReceipt,
  SelfEvolutionStatus,
  SelfEvolutionStore,
} from "./types.ts";
import { ASSET_KIND_DOMAIN } from "./types.ts";
import { GOVERNANCE_KIND } from "./storage.ts";
import { validateVerdict, type VerdictValidation } from "./verdict.ts";
import { effectScore } from "./use-ledger.ts";
import { getWorldEntity, listWorldRelations } from "./world-model.ts";

export const PROMOTION_KIND = "self_evolution_promotion";

const REUSABLE_PROJECT: readonly SelfEvolutionStatus[] = ["project_current", "project_confirmed"];
const REUSABLE_GLOBAL: readonly SelfEvolutionStatus[] = ["global_current"];

export interface AccumulateInput {
  readonly asset_kind: AssetKind;
  readonly asset_ref: AssetRef;
  readonly content_digest: string;
  readonly scenario_key: string;
  readonly scenario_keys?: readonly string[];
  readonly subject_refs?: readonly string[];
  readonly world_entity_refs?: readonly string[];
  readonly world_relation_refs?: readonly string[];
  readonly scope_envelope: ScopeEnvelope;
  readonly source_refs?: readonly JsonObject[];
  readonly evidence_refs?: readonly string[];
  readonly now?: string;
  readonly content_ref?: JsonObject;
}

export interface FeedbackInput {
  readonly candidate_id?: string;
  readonly id?: string;
  readonly asset_ref?: AssetRef;
  readonly receipt_id: string;
  readonly session_id: string;
  readonly task_id: string;
  readonly turn_id: string;
  readonly evidence_ref: string;
  readonly status: FeedbackStatus;
  readonly reason?: string;
  readonly scope_envelope?: ScopeEnvelope;
  readonly now?: string;
}

export interface SearchInput {
  readonly scope_envelope: ScopeEnvelope;
  readonly scenario_key: string;
  readonly scenario_keys?: readonly string[];
  readonly subject_refs?: readonly string[];
  readonly include_global?: boolean;
  readonly canary_project_ids?: readonly string[];
  readonly limit?: number;
}

export interface PromotionResult {
  readonly record: GovernanceRecord;
  readonly validation: VerdictValidation;
  readonly idempotent: boolean;
}

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const row = value as JsonObject;
  return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${stable(row[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stable(value)).digest("hex");
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map(item => item.trim()) : [];
}

function validateScope(value: ScopeEnvelope): void {
  if (!value || !["device", "user", "project", "global"].includes(value.visibility)) throw new Error("scope_envelope.visibility is invalid");
  if (value.visibility === "project" && !(value.project_ids ?? []).some(item => item.trim())) throw new Error("project scope requires project_ids");
}

function validateAssetRef(value: AssetRef): void {
  if (!value || typeof value !== "object") throw new Error("asset_ref is required");
  if (!text(value.id) || !text(value.digest) || !Number.isSafeInteger(value.version) || value.version < 1) {
    throw new Error("asset_ref requires id, digest and a positive version");
  }
}

export function normalizeStatus(value: unknown): SelfEvolutionStatus {
  if (value === "current") return "project_current";
  if (typeof value === "string" && [
    "candidate", "project_current", "project_confirmed", "global_candidate", "global_canary", "global_current", "diagnostic", "degraded", "revoked",
  ].includes(value)) return value as SelfEvolutionStatus;
  throw new Error("unsupported self-evolution status");
}


export function migrateLegacyStatus(value: unknown): SelfEvolutionStatus {
  return value === "current" ? "diagnostic" : normalizeStatus(value);
}

export function recordId(input: Pick<AccumulateInput, "asset_kind" | "content_digest" | "scenario_key" | "scope_envelope">): string {
  return `self_evolution_${digest({
    asset_kind: input.asset_kind,
    content_digest: input.content_digest,
    scenario_key: input.scenario_key,
    scope_envelope: input.scope_envelope,
  }).slice(-24)}`;
}

export function accumulateCandidate(store: SelfEvolutionStore, input: AccumulateInput): GovernanceRecord {
  if (!Object.hasOwn(ASSET_KIND_DOMAIN, input.asset_kind)) throw new Error("unsupported asset kind");
  validateScope(input.scope_envelope);
  validateAssetRef(input.asset_ref);
  if (!text(input.content_digest)) throw new Error("content_digest is required");
  if (!text(input.scenario_key)) throw new Error("scenario_key is required");
  const id = recordId(input);
  const existing = store.find(GOVERNANCE_KIND, id, undefined, false);
  if (existing) return existing as unknown as GovernanceRecord;
  const now = input.now ?? new Date().toISOString();
  const record: GovernanceRecord = {
    id,
    asset_kind: input.asset_kind,
    asset_ref: input.asset_ref,
    content_digest: input.content_digest,
    scenario_key: input.scenario_key,
    scenario_keys: input.scenario_keys ?? [input.scenario_key],
    subject_refs: strings(input.subject_refs).slice(0, 50),
    world_entity_refs: strings(input.world_entity_refs).slice(0, 50),
    world_relation_refs: strings(input.world_relation_refs).slice(0, 50),
    domain: ASSET_KIND_DOMAIN[input.asset_kind],
    scope_envelope: input.scope_envelope,
    status: "candidate",
    version: 1,
    source_refs: objects(input.source_refs).slice(0, 20),
    evidence_refs: strings(input.evidence_refs).slice(0, 50),
    evaluation_refs: [],
    promotion_refs: [],
    ...(input.content_ref ? { content_ref: input.content_ref } : {}),
    history: [{ type: "accumulation", at: now }],
    feedback: [],
    created_at: now,
    updated_at: now,
  };
  return store.create(GOVERNANCE_KIND, id, record as unknown as JsonObject) as unknown as GovernanceRecord;
}

export function getRecord(store: SelfEvolutionStore, id: string): GovernanceRecord | null {
  const raw = store.find(GOVERNANCE_KIND, text(id), undefined, false);
  return raw ? raw as unknown as GovernanceRecord : null;
}

export function listRecords(store: SelfEvolutionStore, limit = 1_000): GovernanceRecord[] {
  return store.list(GOVERNANCE_KIND, limit, undefined, false) as unknown as GovernanceRecord[];
}

/**
 * Attach a human-readable Markdown `content_ref` to an existing governance
 * record. This is an audited mutation: it appends a history event and bumps the
 * record version, rather than silently overwriting the same version.
 *
 * The record body is never inlined here — only the content_ref and its digest
 * are stored, preserving the content-free governance boundary.
 */
export function attachContentRef(
  store: SelfEvolutionStore,
  input: { readonly id: string; readonly content_ref: JsonObject; readonly now?: string },
): GovernanceRecord {
  const id = text(input.id);
  if (!id) throw new Error("candidate id is required");
  const ref = input.content_ref;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) throw new Error("content_ref must be an object");
  if (text(String(ref.format)) !== "markdown" || !text(String(ref.path)) || !text(String(ref.digest))) {
    throw new Error("content_ref must reference a Markdown body with path and digest");
  }
  const record = getRecord(store, id);
  if (!record) throw new Error("content entry not found");
  if (record.status === "revoked") throw new Error("revoked self-evolution record cannot transition");
  const now = input.now ?? new Date().toISOString();
  const event: JsonObject = { type: "content_ref.attached", at: now, path_digest: stable(String(ref.path)), content_digest: text(String(ref.digest)) };
  const next = append({ ...record, content_ref: ref }, event, now);
  return save(store, next);
}

function append(record: GovernanceRecord, event: JsonObject, now: string): GovernanceRecord {
  return {
    ...record,
    version: record.version + 1,
    updated_at: now,
    history: [...record.history, event],
  };
}

function save(store: SelfEvolutionStore, record: GovernanceRecord): GovernanceRecord {
  return store.save(GOVERNANCE_KIND, record.id, record as unknown as JsonObject, record.version) as unknown as GovernanceRecord;
}

export function projectTransition(record: GovernanceRecord, target: SelfEvolutionStatus, event: JsonObject, now = new Date().toISOString()): GovernanceRecord {
  const allowed: Record<SelfEvolutionStatus, readonly SelfEvolutionStatus[]> = {
    candidate: ["project_current", "diagnostic", "revoked"],
    diagnostic: ["project_current", "revoked"],
    degraded: ["project_current", "revoked"],
    project_current: ["project_confirmed", "diagnostic", "degraded", "revoked", "global_candidate"],
    project_confirmed: ["diagnostic", "degraded", "revoked", "global_candidate"],
    global_candidate: ["global_canary", "degraded", "revoked"],
    global_canary: ["global_current", "degraded", "revoked"],
    global_current: ["degraded", "revoked"],
    revoked: [],
  };
  if (!allowed[record.status].includes(target)) throw new Error(`illegal self-evolution transition: ${record.status} -> ${target}`);
  return append({ ...record, status: target }, { ...event, from: record.status, to: target, at: now }, now);
}

export function promoteProject(
  store: SelfEvolutionStore,
  args: { readonly candidate_id: string; readonly verdict: unknown; readonly now?: string; readonly trustedVerifiers?: readonly string[] },
): PromotionResult {
  const record = getRecord(store, args.candidate_id);
  if (!record) throw new Error("candidate not found");
  const validation = validateVerdict(args.verdict, {
    candidate: record,
    target: "project",
    now: args.now,
    trustedVerifiers: args.trustedVerifiers,
  });
  const verdict = args.verdict as JsonObject | undefined;
  const evaluation = text(verdict?.evidence_digest);
  if (record.evaluation_refs.includes(evaluation) && (record.status === "project_current" || record.status === "project_confirmed")) {
    return { record, validation, idempotent: true };
  }
  const now = args.now ?? new Date().toISOString();
  const status: SelfEvolutionStatus = validation.allowed ? "project_current" : "diagnostic";
  const event = { type: "evaluation", status, evidence_ref: text(verdict?.evidence_ref), evidence_digest: evaluation };
  const attestationMode = text(verdict?.attestation_mode);
  const simEvent = {
    type: "sim.experience",
    at: now,
    rationale: validation.allowed ? "verdict passed project promotion gates" : `verdict rejected: ${validation.reasons.join("; ")}`,
    expected_effect: validation.allowed ? "reuse this asset in project-scoped work" : "keep candidate for repair and revalidation",
    observed_effect: null,
    evaluation_context: {
      contract_id: text(verdict?.contract_id) || undefined,
      verifier: text(verdict?.verifier) || undefined,
      ...(attestationMode ? { attestation_mode: attestationMode, independent: verdict?.independent === true } : {}),
      held_out: verdict?.held_out === true,
      scenario_key: record.scenario_key,
      scope: record.scope_envelope,
      candidate_digest: record.content_digest,
      candidate_version: record.version,
    },
  };
  let next = record.status === status ? append(record, event, now) : projectTransition(record, status, event, now);
  next = append(next, simEvent, now);
  next = {
    ...next,
    evaluation_refs: evaluation && !next.evaluation_refs.includes(evaluation) ? [...next.evaluation_refs, evaluation] : next.evaluation_refs,
    promotion_refs: [...next.promotion_refs, `${record.id}:${evaluation || "invalid"}`],
  };
  return { record: save(store, next), validation, idempotent: false };
}

function feedbackIdentity(input: Pick<FeedbackInput, "session_id" | "task_id">): string {
  return `${text(input.session_id)}:${text(input.task_id)}`;
}

function feedbackRecords(record: GovernanceRecord): JsonObject[] {
  return Array.isArray(record.feedback) ? [...record.feedback] : [];
}

function confirmedIdentities(record: GovernanceRecord): string[] {
  return [...new Set(feedbackRecords(record)
    .filter(item => item.status === "confirmed" && text(item.session_id) && text(item.task_id))
    .map(item => feedbackIdentity({ session_id: text(item.session_id), task_id: text(item.task_id) })))];
}

function requireFeedbackBinding(input: FeedbackInput): void {
  for (const field of ["receipt_id", "session_id", "task_id", "turn_id", "evidence_ref"] as const) {
    if (!text(input[field])) throw new Error(`${field} is required for feedback`);
  }
  if (!input.asset_ref) throw new Error("asset_ref is required for feedback");
  validateAssetRef(input.asset_ref);
}

function scopeMatchesFeedback(record: GovernanceRecord, requested: ScopeEnvelope | undefined): boolean {
  if (!requested) return true;
  if (requested.visibility !== record.scope_envelope.visibility) return false;
  if (requested.visibility === "project") {
    const current = new Set(record.scope_envelope.project_ids ?? []);
    return (requested.project_ids ?? []).some(id => current.has(id));
  }
  if (requested.visibility === "global") return record.scope_envelope.visibility === "global";
  return true;
}

function findFeedbackRecord(store: SelfEvolutionStore, input: FeedbackInput): GovernanceRecord {
  const id = text(input.candidate_id ?? input.id);
  const record = id ? getRecord(store, id)
    : listRecords(store).find(item => item.asset_ref.id === input.asset_ref!.id) ?? null;
  if (!record) throw new Error("content entry not found");
  if (!scopeMatchesFeedback(record, input.scope_envelope)) throw new Error("feedback scope does not match record");
  if (input.asset_ref && input.asset_ref.id !== record.asset_ref.id) throw new Error("feedback asset_ref does not match record");
  if (input.asset_ref && input.asset_ref.digest !== record.asset_ref.digest) throw new Error("feedback asset_ref digest does not match record");
  return record;
}

export function feedback(store: SelfEvolutionStore, input: FeedbackInput): GovernanceRecord {
  requireFeedbackBinding(input);
  const record = findFeedbackRecord(store, input);
  if (record.status === "revoked") {
    if (input.status === "revoked") return record;
    throw new Error("revoked self-evolution record cannot transition");
  }
  if (input.status === "confirmed" && !["project_current", "project_confirmed", "global_canary", "global_current"].includes(record.status)) {
    throw new Error("confirmed feedback requires a reusable record");
  }
  const now = input.now ?? new Date().toISOString();
  const event: JsonObject = {
    type: `feedback.${input.status}`,
    status: input.status,
    reason: text(input.reason),
    receipt_id: text(input.receipt_id),
    session_id: text(input.session_id),
    task_id: text(input.task_id),
    turn_id: text(input.turn_id),
    evidence_ref: text(input.evidence_ref),
    at: now,
  };
  const prior = feedbackRecords(record).some(item => item.receipt_id === event.receipt_id
    && item.session_id === event.session_id && item.task_id === event.task_id && item.turn_id === event.turn_id
    && item.status === event.status);
  if (prior) return record;

  if (input.status === "revoked") {
    const next = append(record, event, now);
    return save(store, { ...next, status: "revoked", feedback: [...feedbackRecords(record), event, simFeedbackEvent(event, input.reason)] });
  }
  if (input.status === "degraded") {
    const next = record.status === "degraded" ? append(record, event, now) : projectTransition(record, "degraded", event, now);
    return save(store, { ...next, feedback: [...feedbackRecords(record), event, simFeedbackEvent(event, input.reason)] });
  }

  const identities = new Set(confirmedIdentities(record));
  identities.add(feedbackIdentity(input));
  const nextStatus: SelfEvolutionStatus = identities.size >= 2 && record.status === "project_current"
    ? "project_confirmed"
    : record.status;
  let next = record.status === nextStatus ? append(record, event, now) : projectTransition(record, nextStatus, event, now);
  next = { ...next, feedback: [...feedbackRecords(record), event, simFeedbackEvent(event, input.reason)] };
  return save(store, next);
}

function simFeedbackEvent(event: JsonObject, reason: string | undefined): JsonObject {
  return {
    type: "sim.feedback",
    status: event.status,
    at: event.at,
    rationale: text(reason) || `receipt-bound ${String(event.status)} feedback`,
    expected_effect: "observed outcome should guide future reuse and revalidation",
    observed_effect: String(event.status),
    evaluation_context: {
      verifier: "host-feedback",
      held_out: false,
      scope: undefined,
    },
  };
}


export function revokeRecord(
  store: SelfEvolutionStore,
  input: { readonly id: string; readonly reason: string; readonly actor?: string; readonly now?: string },
): GovernanceRecord {
  const id = text(input.id);
  const reason = text(input.reason);
  if (!id) throw new Error("candidate id is required");
  if (!reason) throw new Error("revocation reason is required");
  const record = getRecord(store, id);
  if (!record) throw new Error("content entry not found");
  if (record.status === "revoked") return record;
  const now = input.now ?? new Date().toISOString();
  const event: JsonObject = {
    type: "feedback.revoked",
    status: "revoked",
    reason,
    actor: text(input.actor) || "workbench-operator",
    source: "workbench",
    at: now,
  };
  const next = append(record, event, now);
  return save(store, { ...next, status: "revoked", feedback: [...feedbackRecords(record), event] });
}

export type OperatorDecision = "confirmed" | "rejected" | "revoked";


export function operatorDecision(
  store: SelfEvolutionStore,
  input: {
    readonly id: string;
    readonly decision: OperatorDecision;
    readonly reason?: string;
    readonly actor?: string;
    readonly now?: string;
  },
): GovernanceRecord {
  if (input.decision === "revoked") {
    return revokeRecord(store, { id: input.id, reason: text(input.reason) || "operator revoked", actor: input.actor, now: input.now });
  }
  const id = text(input.id);
  if (!id) throw new Error("candidate id is required");
  const reason = text(input.reason);
  if (input.decision === "rejected" && !reason) throw new Error("rejection reason is required");
  const record = getRecord(store, id);
  if (!record) throw new Error("content entry not found");
  if (record.status === "revoked") throw new Error("revoked self-evolution record cannot transition");
  const actor = text(input.actor) || "workbench-operator";
  if (feedbackRecords(record).some(item => item.operator_decision === input.decision && item.actor === actor)) return record;
  const now = input.now ?? new Date().toISOString();
  const event: JsonObject = {
    type: `operator.${input.decision}`,
    status: `operator_${input.decision}`,
    operator_decision: input.decision,
    reason,
    actor,
    source: "workbench",
    at: now,
  };
  const target: SelfEvolutionStatus = input.decision === "confirmed"
    ? record.status
    : record.status === "candidate" || record.status === "diagnostic" ? "diagnostic" : "degraded";
  const next = target === record.status ? append(record, event, now) : projectTransition(record, target, event, now);
  return save(store, {
    ...next,
    ...(input.decision === "confirmed" ? { review_status: "resolved" as const } : {}),
    feedback: [...feedbackRecords(record), event],
  });
}

function projectIdOf(record: GovernanceRecord): string[] {
  return [...(record.scope_envelope.project_ids ?? [])];
}

export function scopeMatches(record: GovernanceRecord, target: ScopeEnvelope, includeGlobal: boolean, canaryProjectIds: readonly string[]): boolean {
  if (!scopeMatchesTarget(record, target, includeGlobal, canaryProjectIds)) return false;
  return scopeMatchesAudience(record, target) && scopeMatchesPurpose(record, target) && scopeMatchesRetention(record, target)
    && scopeMatchesTenant(record, target) && scopeMatchesCustody(record, target);
}

function scopeMatchesCustody(record: GovernanceRecord, target: ScopeEnvelope): boolean {
  if (!target.custody) return true;
  return record.scope_envelope.custody === target.custody;
}

function scopeMatchesTarget(record: GovernanceRecord, target: ScopeEnvelope, includeGlobal: boolean, canaryProjectIds: readonly string[]): boolean {
  if (record.scope_envelope.visibility === "global") {
    if (!includeGlobal) return false;
    if (record.status === "global_canary") {
      const recordCanary = strings((record as unknown as JsonObject).canary_project_ids);
      const targetProjects = target.project_ids ?? [];
      return targetProjects.some(id => recordCanary.includes(id) && canaryProjectIds.includes(id));
    }
    return record.status === "global_current";
  }
  if (!REUSABLE_PROJECT.includes(record.status)) return false;
  const targetProjects = new Set(target.project_ids ?? []);
  return projectIdOf(record).some(id => targetProjects.has(id));
}

function scopeMatchesAudience(record: GovernanceRecord, target: ScopeEnvelope): boolean {
  const targetAudience = target.audience ?? [];
  if (!targetAudience.length) return true;
  const recordAudience = record.scope_envelope.audience ?? [];
  return targetAudience.every(audience => recordAudience.includes(audience));
}

function scopeMatchesPurpose(record: GovernanceRecord, target: ScopeEnvelope): boolean {
  const targetPurpose = target.purpose ?? [];
  if (!targetPurpose.length) return true;
  const recordPurpose = record.scope_envelope.purpose ?? [];
  return targetPurpose.every(purpose => recordPurpose.includes(purpose));
}

function scopeMatchesRetention(record: GovernanceRecord, target: ScopeEnvelope): boolean {
  const targetRetention = target.retention ?? [];
  if (!targetRetention.length) return true;
  const recordRetention = record.scope_envelope.retention ?? [];
  return targetRetention.every(retention => recordRetention.includes(retention));
}

function scopeMatchesTenant(record: GovernanceRecord, target: ScopeEnvelope): boolean {
  const targetTenant = target.tenant_id;
  if (!targetTenant) return true;
  return record.scope_envelope.tenant_id === targetTenant;
}

function reusable(record: GovernanceRecord): boolean {
  return REUSABLE_PROJECT.includes(record.status) || REUSABLE_GLOBAL.includes(record.status) || record.status === "global_canary";
}

function worldRefsUsable(store: SelfEvolutionStore, record: GovernanceRecord,
  relations: ReadonlyMap<string, { status: string }>): boolean {
  for (const id of record.world_entity_refs ?? []) {
    const entity = getWorldEntity(store, id);
    if (!entity || ["revoked", "stale", "merged", "needs_review"].includes(entity.status)) return false;
  }
  for (const id of record.world_relation_refs ?? []) {
    const relation = relations.get(id);
    if (!relation || relation.status !== "active") return false;
  }
  return true;
}

/** A routeable asset must explain why it changed, what it expected and where it applies. */
export function hasCompleteSim(record: GovernanceRecord): boolean {
  return (record.history ?? []).some(event => {
    const type = text(event.type);
    if (!type.startsWith("sim.")) return false;
    if (!text(event.rationale) || !text(event.expected_effect)) return false;
    const context = event.evaluation_context;
    return Boolean(context && typeof context === "object" && !Array.isArray(context)
      && text((context as JsonObject).verifier) && text((context as JsonObject).scenario_key));
  });
}

export function search(store: SelfEvolutionStore, input: SearchInput): SelfEvolutionReceipt {
  const limit = Math.max(0, Math.min(100, Math.floor(input.limit ?? 20)));
  if (!text(input.scenario_key) || limit === 0) return { scope: input.scope_envelope, scenario_key: text(input.scenario_key), entries: [] };
  const canary = new Set(input.canary_project_ids ?? []);
  const scenarios = new Set([text(input.scenario_key), ...(input.scenario_keys ?? []).map(item => text(item))].filter(Boolean));
  const subjects = new Set((input.subject_refs ?? []).map(item => text(item)).filter(Boolean));
  const relations = new Map(listWorldRelations(store, undefined, true).map(relation => [relation.id, relation]));
  const rows = listRecords(store)
    .filter(record => record.content_digest
      && (scenarios.has(record.scenario_key) || (record.scenario_keys ?? []).some(key => scenarios.has(key))))
    .filter(record => subjects.size === 0 || (record.subject_refs ?? []).some(ref => subjects.has(ref)))
    .filter(record => reusable(record))
    .filter(record => worldRefsUsable(store, record, relations))
    .filter(record => scopeMatches(record, input.scope_envelope, input.include_global === true, [...canary]))
    .sort((left, right) => {

      const specificity = (record: GovernanceRecord) => record.scope_envelope.visibility === "project" ? 0 : 1;
      const effect = (record: GovernanceRecord) => effectScore(store, record.id);
      return specificity(left) - specificity(right) || effect(right) - effect(left) || right.updated_at.localeCompare(left.updated_at);
    });
  const seen = new Set<string>();
  const entries: Array<SelfEvolutionReceipt["entries"][number]> = [];
  for (const record of rows) {
    if (seen.has(record.content_digest)) continue;
    seen.add(record.content_digest);
    entries.push({
      id: record.id,
      asset_ref: record.asset_ref,
      digest: record.content_digest,
      version: record.version,
      asset_kind: record.asset_kind,
      scenario_key: record.scenario_key,
      status: record.status,
      scope: record.scope_envelope,
    });
    if (entries.length >= limit) break;
  }
  return { scope: input.scope_envelope, scenario_key: text(input.scenario_key), entries };
}

export function listSelfEvolutionRecords(store: SelfEvolutionStore, limit = 1000): GovernanceRecord[] {
  return listRecords(store, limit);
}

export function receiptFromRecords(records: readonly GovernanceRecord[], scope: ScopeEnvelope, scenarioKey: string): SelfEvolutionReceipt {
  return {
    scope,
    scenario_key: scenarioKey,
    entries: records.map(record => ({
      id: record.id,
      asset_ref: record.asset_ref,
      digest: record.content_digest,
      version: record.version,
      asset_kind: record.asset_kind,
      scenario_key: record.scenario_key,
      status: record.status,
      scope: record.scope_envelope,
    })),
  };
}

export function confirmedSessionCount(record: GovernanceRecord): number {
  return confirmedIdentities(record).length;
}
