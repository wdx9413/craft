import type { EvaluationVerdict, GovernanceRecord, JsonObject, ScopeEnvelope, SelfEvolutionStore, ApprovalSignature } from "./types.ts";
import { validateVerdict } from "./verdict.ts";
import { verifySignedApproval } from "./verdict.ts";
import { confirmedSessionCount, getRecord, listRecords, projectTransition } from "./governance.ts";

export const GLOBAL_PROJECT_MINIMUM = 3;
export const GLOBAL_SESSIONS_PER_PROJECT = 2;
export const GLOBAL_SCREENING_PAIRS = 3;
export const GLOBAL_EFFECT_PAIRS = 5;
// Craft-eval is an eligible approval authority: its signed/bound report is the
// evidence, so a separate human signature is not required unless the operator
// supplied one. A human may also pass an explicit approval_ref directly.
const EVALUATOR_APPROVAL_REF = "craft-eval";
const GLOBAL_ROLLBACK_KIND = "self_evolution_global_rollback";

export interface GlobalQualificationInput {
  readonly content_digest: string;
  readonly matched_pairs: number;
  readonly held_out: EvaluationVerdict;
  readonly approval_ref: string;
  readonly approval_signature?: ApprovalSignature;
  readonly now?: string;
}

export interface GlobalCanaryInput {
  readonly candidate_id: string;
  readonly canary_project_ids: readonly string[];
  readonly approval_ref: string;
  readonly approval_signature?: ApprovalSignature;
  readonly now?: string;
}

export interface GlobalCurrentInput {
  readonly candidate_id: string;
  readonly matched_pairs: number;
  readonly canary_passed: boolean;
  readonly approval_ref: string;
  readonly approval_signature?: ApprovalSignature;
  readonly now?: string;
}

export interface GlobalFeedbackInput {
  readonly candidate_id: string;
  readonly status: "degraded" | "revoked";
  readonly receipt_id: string;
  readonly session_id: string;
  readonly task_id: string;
  readonly turn_id: string;
  readonly evidence_ref: string;
  readonly reason?: string;
  readonly now?: string;
}

export interface GlobalQualificationResult {
  readonly record: GovernanceRecord;
  readonly idempotent: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requireApproval(value: ApprovalSignature | string): void {
  if (typeof value === "string") {
    if (!text(value)) throw new Error("approval_ref is required");
    return;
  }
  if (!value || Object.keys(value).length === 0) throw new Error("approval_ref is required");
  const result = verifySignedApproval(value);
  if (!result.allowed) {
    throw new Error("approval signature validation failed: " + result.reasons.join("; "));
  }
}

function save(store: SelfEvolutionStore, record: GovernanceRecord): GovernanceRecord {
  return store.save("self_evolution_governance", record.id, record as unknown as JsonObject, record.version) as unknown as GovernanceRecord;
}

function simEvent(type: string, at: string, rationale: string, expected: string,
  context: JsonObject, observed: string | null = null): JsonObject {
  return {
    type, at, rationale, expected_effect: expected, observed_effect: observed,
    evaluation_context: context,
    applicability: { purpose: ["reuse"], audience: ["project"], retention: ["long_term"] },
  };
}

export function globalRecordId(contentDigest: string): string {
  return `self_evolution_global_${contentDigest.replace(/^sha256:/u, "").slice(0, 24)}`;
}

function projectsFor(records: readonly GovernanceRecord[]): Map<string, GovernanceRecord[]> {
  const groups = new Map<string, GovernanceRecord[]>();
  for (const record of records) {
    for (const project of record.scope_envelope.project_ids ?? []) {
      const key = text(project);
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), record]);
    }
  }
  return groups;
}

function globalScope(projectIds: readonly string[]): ScopeEnvelope {
  return { visibility: "global", project_ids: [...new Set(projectIds)] };
}

function asGlobal(record: GovernanceRecord): GovernanceRecord & { readonly canary_project_ids?: readonly string[] } {
  return record as GovernanceRecord & { readonly canary_project_ids?: readonly string[] };
}

export function qualifyGlobalCandidate(store: SelfEvolutionStore, input: GlobalQualificationInput): GlobalQualificationResult {
  const contentDigest = text(input.content_digest);
  if (!contentDigest) throw new Error("content_digest is required");
  if (!Number.isSafeInteger(input.matched_pairs) || input.matched_pairs < GLOBAL_SCREENING_PAIRS) {
    throw new Error(`global qualification requires at least ${GLOBAL_SCREENING_PAIRS} matched pairs`);
  }
  requireApproval(((input as { approval_ref?: string }).approval_ref ?? (input as { approval_signature?: ApprovalSignature }).approval_signature ?? ({} as ApprovalSignature)) as ApprovalSignature | string);
  const projects = projectsFor(listRecords(store).filter(record => record.content_digest === contentDigest && record.status === "project_confirmed"));
  if (projects.size < GLOBAL_PROJECT_MINIMUM) throw new Error(`global qualification requires at least ${GLOBAL_PROJECT_MINIMUM} project scopes`);
  for (const [project, records] of projects) {
    const verifiedSessions = Math.max(0, ...records.map(confirmedSessionCount));
    if (verifiedSessions < GLOBAL_SESSIONS_PER_PROJECT) {
      throw new Error(`project ${project} requires ${GLOBAL_SESSIONS_PER_PROJECT} independent confirmed sessions`);
    }
  }

  const first = [...projects.values()].flat()[0]!;
  const heldOut = validateVerdict(input.held_out, {
    candidate: first,
    target: "global",
    now: input.now,
    requireHeldOut: true,
  });
  if (!heldOut.allowed) throw new Error(`global held-out verdict rejected: ${heldOut.reasons.join("; ")}`);

  const id = globalRecordId(contentDigest);
  const existing = store.find("self_evolution_governance", id, undefined, false) as unknown as GovernanceRecord | null;
  if (existing) {
    if (["global_candidate", "global_canary", "global_current"].includes(existing.status)) return { record: existing, idempotent: true };
    throw new Error("global record exists in a non-promotable state");
  }
  const now = input.now ?? new Date().toISOString();
  const record: GovernanceRecord = {
    id,
    asset_kind: first.asset_kind,
    asset_ref: first.asset_ref,
    content_digest: contentDigest,
    scenario_key: first.scenario_key,
    domain: first.domain,
    scope_envelope: globalScope([...projects.keys()]),
    status: "global_candidate",
    version: 1,
    source_refs: [...projects.values()].flat().map(item => ({ kind: "project_governance_record", id: item.id, version: item.version, digest: item.content_digest })),
    evidence_refs: [...new Set([input.held_out.evidence_digest, ...(first.evidence_refs ?? [])])],
    evaluation_refs: [input.held_out.evidence_digest],
    promotion_refs: [text(input.approval_ref)],
    history: [
      { type: "global_qualification", at: now, matched_pairs: input.matched_pairs, approval_ref: text(input.approval_ref) },
      simEvent("sim.global_candidate", now, "global qualification passed project, held-out and pair gates",
        "make this asset available to canary projects without widening scope",
        { verifier: input.held_out.verifier, contract_id: input.held_out.contract_id, held_out: true,
          scenario_key: first.scenario_key, scope: globalScope([...projects.keys()]), matched_pairs: input.matched_pairs }),
    ],
    feedback: [],
    created_at: now,
    updated_at: now,
  };
  return { record: store.create("self_evolution_governance", id, record as unknown as JsonObject) as unknown as GovernanceRecord, idempotent: false };
}

export function startGlobalCanary(store: SelfEvolutionStore, input: GlobalCanaryInput): GovernanceRecord {
  const record = getRecord(store, input.candidate_id);
  if (!record) throw new Error("global candidate not found");
  if (record.status !== "global_candidate") throw new Error("global canary requires global_candidate");
  if (!Array.isArray(input.canary_project_ids) || input.canary_project_ids.length === 0) throw new Error("canary_project_ids must not be empty");
  requireApproval(((input as { approval_ref?: string }).approval_ref ?? (input as { approval_signature?: ApprovalSignature }).approval_signature ?? ({} as ApprovalSignature)) as ApprovalSignature | string);
  const now = input.now ?? new Date().toISOString();
  const transitioned = projectTransition(record, "global_canary", {
    type: "global_canary_start", approval_ref: text(input.approval_ref), canary_project_ids: [...new Set(input.canary_project_ids)],
  }, now);
  const next = { ...transitioned, canary_project_ids: [...new Set(input.canary_project_ids)] } as GovernanceRecord;
  return save(store, next);
}

export function promoteGlobalCurrent(store: SelfEvolutionStore, input: GlobalCurrentInput): GovernanceRecord {
  const record = getRecord(store, input.candidate_id);
  if (!record) throw new Error("global candidate not found");
  if (record.status !== "global_canary") throw new Error("global current requires global_canary");
  if (!Number.isSafeInteger(input.matched_pairs) || input.matched_pairs < GLOBAL_EFFECT_PAIRS) {
    throw new Error(`global current requires at least ${GLOBAL_EFFECT_PAIRS} matched pairs`);
  }
  if (input.canary_passed !== true) throw new Error("global current requires a passed canary");
  requireApproval(((input as { approval_ref?: string }).approval_ref ?? (input as { approval_signature?: ApprovalSignature }).approval_signature ?? ({} as ApprovalSignature)) as ApprovalSignature | string);
  const now = input.now ?? new Date().toISOString();
  const transitioned = projectTransition(record, "global_current", {
    type: "global_current", approval_ref: text(input.approval_ref), matched_pairs: input.matched_pairs,
  }, now);
  const withSim: GovernanceRecord = {
    ...transitioned,
    version: transitioned.version + 1,
    updated_at: now,
    history: [...transitioned.history, simEvent("sim.global_current", now,
      "global canary passed and current activation was approved",
      "reuse this global asset in projects that explicitly allow global context",
      { verifier: "global-governance", held_out: true, scenario_key: record.scenario_key,
        scope: record.scope_envelope, matched_pairs: input.matched_pairs })],
  };
  return save(store, withSim);
}

export function feedbackGlobal(store: SelfEvolutionStore, input: GlobalFeedbackInput): GovernanceRecord {
  for (const field of ["receipt_id", "session_id", "task_id", "turn_id", "evidence_ref"] as const) {
    if (!text(input[field])) throw new Error(`${field} is required for global feedback`);
  }
  const record = getRecord(store, input.candidate_id);
  if (!record) throw new Error("global record not found");
  if (!["global_canary", "global_current"].includes(record.status)) throw new Error("global feedback requires global_canary or global_current");
  if (!["degraded", "revoked"].includes(input.status)) throw new Error("global feedback supports degraded or revoked only");
  const now = input.now ?? new Date().toISOString();
  const rollbackRef = record.status === "global_current"
    ? `${record.id}@v${record.version}`
    : record.rollback_ref;
  if (rollbackRef && !store.find(GLOBAL_ROLLBACK_KIND, rollbackRef, undefined, false)) {
    store.create(GLOBAL_ROLLBACK_KIND, rollbackRef, { ...record, rollback_of: record.id } as unknown as JsonObject);
  }
  const next = projectTransition(record, input.status, {
    type: `feedback.${input.status}`,
    receipt_id: text(input.receipt_id),
    session_id: text(input.session_id),
    task_id: text(input.task_id),
    turn_id: text(input.turn_id),
    evidence_ref: text(input.evidence_ref),
    reason: text(input.reason),
    review_required: true,
  }, now);
  return save(store, {
    ...next,
    ...(rollbackRef ? { rollback_ref: rollbackRef } : {}),
    review_required: true,
    review_status: "required",
    feedback: [...next.feedback, { status: input.status, receipt_id: text(input.receipt_id), review_required: true, at: now },
      simEvent("sim.feedback", now, "global asset received negative feedback", "review and roll back if the regression is confirmed",
        { verifier: "global-governance", scenario_key: record.scenario_key, scope: record.scope_envelope }, input.status)],
  });
}


export function globalRollbackRef(record: GovernanceRecord): string | null {
  return text(record.rollback_ref) || null;
}

export function resolveGlobalRollback(store: SelfEvolutionStore, record: GovernanceRecord): GovernanceRecord | null {
  const ref = globalRollbackRef(record);
  if (!ref) return null;
  const row = store.find(GLOBAL_ROLLBACK_KIND, ref, undefined, false);
  return row ? row as unknown as GovernanceRecord : null;
}


export function restoreGlobalRollback(store: SelfEvolutionStore, record: GovernanceRecord): GovernanceRecord {
  const snapshot = resolveGlobalRollback(store, record);
  if (!snapshot) throw new Error("no audited global rollback snapshot is available");
  const at = new Date().toISOString();
  const { id: _snapshotId, ...restored } = snapshot;
  return save(store, {
    ...restored,
    id: record.id,
    status: "global_current",
    version: record.version + 1,
    updated_at: at,
    review_required: false,
    review_status: "resolved",
    history: [...record.history, { type: "global_rollback", at, restored_from: record.rollback_ref }],
  });
}

export function canaryVisible(record: GovernanceRecord, projectId: string): boolean {
  if (record.status !== "global_canary") return record.status === "global_current";
  return (asGlobal(record).canary_project_ids ?? []).includes(projectId);
}
