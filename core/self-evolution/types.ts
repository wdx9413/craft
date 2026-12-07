export type JsonObject = Record<string, unknown>;

export type AssetKind =
  | "decision"
  | "fact"
  | "rule"
  | "preference"
  | "procedure"
  | "acceptance"
  | "diagnostic"
  | "script_artifact"
  | "note";

export type AssetDomain = "knowledge" | "memory" | "experience" | "notes";

export type SelfEvolutionStatus =
  | "candidate"
  | "project_current"
  | "project_confirmed"
  | "global_candidate"
  | "global_canary"
  | "global_current"
  | "diagnostic"
  | "degraded"
  | "revoked";

export type FeedbackStatus = "confirmed" | "degraded" | "revoked";

/** Structured experience handoff. It is governance history, not evidence or authority. */
export interface SelfImprovementMemory {
  readonly rationale: string;
  readonly expected_effect: string;
  readonly observed_effect: string | null;
  readonly evaluation_context?: {
    readonly contract_id?: string;
    readonly verifier?: string;
    readonly held_out?: boolean;
    readonly scenario_key?: string;
    readonly scope?: ScopeEnvelope;
    readonly candidate_digest?: string;
    readonly candidate_version?: number;
  };
  readonly applicability?: {
    readonly audience?: readonly string[];
    readonly purpose?: readonly string[];
    readonly retention?: readonly string[];
  };
  readonly counterfactual_lesson?: string;
}

export type Visibility = "device" | "user" | "project" | "global";

export interface ScopeEnvelope {
  readonly visibility: Visibility;
  readonly project_ids?: readonly string[];
  readonly user_id?: string;
  readonly device_ids?: readonly string[];
  readonly tenant_id?: string;
  /** Semantic owner/custodian; never inferred from a path or a model statement. */
  readonly custody?: string;
  readonly audience?: readonly string[];
  readonly purpose?: readonly string[];
  /** Retention tags such as `session`, `90d`, `long_term`; not an ACL. */
  readonly retention?: readonly string[];
}

export type WorldEntityKind =
  | "device"
  | "device_runtime"
  | "application"
  | "application_instance"
  | "system"
  | "cluster"
  | "cluster_node"
  | "service_instance"
  | "system_connection"
  | "product"
  | "surface"
  | "page"
  | "endpoint"
  | "artifact"
  | "procedure"
  | "assertion"
  | "evidence"
  | "note"
  | "unknown";

export type WorldEntityStatus = "observed" | "candidate" | "confirmed" | "active" | "stale" | "revoked" | "merged" | "needs_review";

export interface WorldEntity {
  readonly id: string;
  readonly kind: WorldEntityKind;
  readonly name: string;
  readonly scope_envelope: ScopeEnvelope;
  readonly status: WorldEntityStatus;
  readonly version: number;
  readonly aliases: readonly string[];
  readonly attributes: JsonObject;
  readonly history: readonly JsonObject[];
  readonly created_at: string;
  readonly updated_at: string;
}

export type WorldRelationKind =
  | "runs_on"
  | "hosts"
  | "accesses"
  | "realized_by"
  | "exposes"
  | "contains"
  | "accessed_via"
  | "applies_to"
  | "uses"
  | "verified_by"
  | "evidenced_by"
  | "about"
  | "supersedes"
  | "derived_from"
  | "scoped_to"
  | "same_as"
  | "instance_of";

export interface WorldRelation {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: WorldRelationKind;
  readonly scope_envelope: ScopeEnvelope;
  readonly evidence_refs: readonly string[];
  readonly status: "active" | "revoked";
  readonly version: number;
  readonly history: readonly JsonObject[];
  readonly created_at: string;
}

export interface ArtifactRef {
  readonly kind: "script" | "screenshot" | "dom" | "diff" | "test_report" | "document";
  readonly ref: string;
  readonly digest: string;
  readonly runtime?: string;
  readonly entrypoint?: string;
}

export interface TaskTraceStep {
  readonly kind: "tool" | "command" | "ui_action" | "edit";
  readonly name: string;
  readonly input_digest?: string;
  readonly outcome: "passed" | "failed" | "unknown";
  readonly artifact_refs?: readonly ArtifactRef[];
}

export interface TaskTrace {
  readonly goal: string;
  readonly source_kind: "user_statement" | "document" | "tool_trace" | "failure" | "approval";
  readonly steps: readonly TaskTraceStep[];
  readonly artifacts: readonly ArtifactRef[];
  readonly world_context?: {
    readonly device_id?: string;
    readonly device_runtime_id?: string;
    readonly application_instance_id?: string;
    readonly system_id?: string;
    readonly surface_id?: string;
    readonly page_id?: string;
    readonly network_ids?: readonly string[];
  };
  readonly verifier: {
    readonly kind: "test" | "command" | "page_assertion" | "human_review" | "external";
    readonly outcome: "passed" | "failed" | "unknown";
    readonly evidence_ref?: string;
  };
  readonly user_corrections: readonly string[];
  readonly approvals: readonly string[];
  readonly scope: ScopeEnvelope;
  readonly session_id: string;
  readonly task_id: string;
}

export interface ScenarioSelectors {
  readonly source_kind?: readonly string[];
  readonly asset_kind?: readonly AssetKind[];
  readonly tool_family?: readonly string[];
  readonly command_kind?: readonly string[];
  readonly artifact_kind?: readonly ArtifactRef["kind"][];
  readonly ui_action?: readonly string[];
  readonly file_glob?: readonly string[];
  readonly test_outcome?: readonly string[];
  readonly runtime_kind?: readonly string[];
}

export interface ScenarioDescriptor {
  readonly key: string;
  readonly domain_hint: AssetDomain;
  readonly selectors: ScenarioSelectors;
  readonly applies_when: string;
  readonly excludes: string;
  readonly reuse_form: "note" | "guideline" | "runbook" | "procedure";
  readonly verification: "external" | "shadow" | "threshold" | "user_confirmed";
  readonly version: number;
  readonly status: "candidate" | "active" | "retired";
  readonly parent_key?: string;
}

export interface EvaluationVerdict {
  readonly schema_version: "craft.self-evolution.verdict.v1";
  readonly candidate_id: string;
  readonly candidate_digest: string;
  readonly candidate_version: number;
  readonly contract_id: string;
  readonly contract_version: string;
  readonly contract_expires_at?: string;
  readonly expires_at?: string;
  readonly verifier: string;
  readonly verifier_key_id?: string;
  readonly verifier_signature?: string;
  readonly report_artifact_digest?: string;
  readonly evaluation_environment_digest?: string;
  readonly budget_digest?: string;
  readonly verified: boolean;
  readonly report_passed: boolean;
  readonly evidence_ref: string;
  readonly evidence_digest: string;
  readonly evaluated_at: string;
  readonly evaluator_session_id: string;
  readonly evaluator_task_id: string;
  readonly source_session_id: string;
  readonly source_task_id: string;
  readonly held_out: boolean;
  readonly scope_envelope: ScopeEnvelope;
  readonly gates: {
    readonly scope_leak_count: number;
    readonly unsupported_claim_rate_max: number;
  };
}

export interface TrustedVerifier {
  readonly verifier: string;
  readonly public_key_pem: string;
  readonly algorithm: "sha256";
  readonly scopes?: readonly string[];
}

export interface ApprovalSignature {
  readonly approver: string;
  readonly approver_key_id: string;
  readonly approval_signature: string;
  readonly approved_scope: ScopeEnvelope;
  readonly approved_at: string;
  readonly expires_at?: string;
}

export interface AssetRef {
  readonly kind: WorldEntityKind;
  readonly id: string;
  readonly version: number;
  readonly digest: string;
}

export interface GovernanceRecord {
  readonly id: string;
  readonly asset_kind: AssetKind;
  readonly asset_ref: AssetRef;
  readonly content_digest: string;
  readonly scenario_key: string;
  readonly scenario_keys?: readonly string[];
  readonly subject_refs?: readonly string[];
  readonly world_entity_refs?: readonly string[];
  readonly world_relation_refs?: readonly string[];
  readonly domain: AssetDomain;
  readonly scope_envelope: ScopeEnvelope;
  readonly status: SelfEvolutionStatus;
  readonly version: number;
  readonly source_refs: readonly JsonObject[];
  readonly evidence_refs: readonly string[];
  readonly evaluation_refs: readonly string[];
  readonly promotion_refs: readonly string[];
  readonly history: readonly JsonObject[];
  readonly feedback: readonly JsonObject[];
  readonly rollback_ref?: string;
  readonly review_required?: boolean;
  readonly review_status?: "required" | "resolved";
  readonly created_at: string;
  readonly updated_at: string;
  readonly content_ref?: JsonObject;
}

export interface SelfEvolutionStore {
  find(kind: string, id: string, version?: number, hydrate?: boolean): JsonObject | null | undefined;
  create(kind: string, id: string, payload: JsonObject): JsonObject;
  save(kind: string, id: string, payload: JsonObject, version?: number): JsonObject;
  list(kind: string, limit?: number, predicate?: (record: JsonObject) => boolean, hydrate?: boolean): JsonObject[];
}

export type NoteSubjectType =
  | "device"
  | "directory"
  | "file"
  | "device_runtime"
  | "application_instance"
  | "surface"
  | "page"
  | "network"
  | "system"
  | "cluster"
  | "cluster_node"
  | "service_instance"
  | "endpoint";

export interface NoteSubject {
  readonly id: string;
  readonly version: number;
  readonly subject_type: NoteSubjectType;
  readonly subject_ref: string;
  readonly scope_envelope: ScopeEnvelope;
  readonly text: string;
  readonly source_refs: readonly JsonObject[];
  readonly status: "observed" | "confirmed" | "revoked";
}

export interface SelfEvolutionReceipt {
  readonly scope: ScopeEnvelope;
  readonly scenario_key: string;
  readonly entries: ReadonlyArray<{
    readonly id: string;
    readonly asset_ref: AssetRef;
    readonly digest: string;
    readonly version: number;
    readonly asset_kind: AssetKind;
    readonly scenario_key: string;
    readonly status: SelfEvolutionStatus;
    readonly scope: ScopeEnvelope;
  }>;
}

export const ASSET_KIND_DOMAIN: Readonly<Record<AssetKind, AssetDomain>> = {
  decision: "knowledge",
  fact: "knowledge",
  rule: "knowledge",
  preference: "memory",
  procedure: "experience",
  acceptance: "experience",
  diagnostic: "experience",
  script_artifact: "experience",
  note: "notes",
};

export const NOTE_SUBJECT_TYPES: readonly NoteSubjectType[] = [
  "device",
  "directory",
  "file",
  "device_runtime",
  "application_instance",
  "surface",
  "page",
  "network",
  "system",
  "cluster",
  "cluster_node",
  "service_instance",
  "endpoint",
];

export const SELF_EVOLUTION_STATUSES: readonly SelfEvolutionStatus[] = [
  "candidate",
  "project_current",
  "project_confirmed",
  "global_candidate",
  "global_canary",
  "global_current",
  "diagnostic",
  "degraded",
  "revoked",
];

export function isAssetKind(value: unknown): value is AssetKind {
  return typeof value === "string" && Object.hasOwn(ASSET_KIND_DOMAIN, value);
}

export function isNoteSubjectType(value: unknown): value is NoteSubjectType {
  return typeof value === "string" && (NOTE_SUBJECT_TYPES as readonly string[]).includes(value);
}
