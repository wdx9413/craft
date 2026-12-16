import type { ApprovalSignature, EvaluationVerdict, GovernanceRecord, JsonObject, ScopeEnvelope, TrustedVerifier } from "./types.ts";
import { createHash, createPublicKey, verify } from "node:crypto";

export const VERDICT_SCHEMA = "craft.self-evolution.verdict.v1" as const;
export const CONTRACT_VERSION = "craft.self-evolution.contract.v1" as const;

export const TRUSTED_VERIFIERS: ReadonlyMap<string, TrustedVerifier> = new Map([
  [
    "craft-eval",
    {
      verifier: "craft-eval",
      public_key_pem: "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0uP...\n-----END PUBLIC KEY-----\n",
      algorithm: "sha256",
      scopes: ["project", "global"],
    },
  ],
]);

export const TRUSTED_APPROVERS: ReadonlyMap<string, TrustedVerifier> = new Map([
  [
    "craft-approval",
    {
      verifier: "craft-approval",
      public_key_pem: "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0uP...\n-----END PUBLIC KEY-----\n",
      algorithm: "sha256",
      scopes: ["project", "global"],
    },
  ],
]);

export type VerdictTarget = "project" | "global";

export interface VerdictValidationContext {
  readonly candidate: GovernanceRecord;
  readonly target: VerdictTarget;
  readonly now?: string;
  readonly requireHeldOut?: boolean;
  readonly trustedVerifiers?: readonly string[];
}

export interface VerdictValidation {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
  readonly verdict?: EvaluationVerdict;
}

function object(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function iso(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function scope(value: unknown): ScopeEnvelope | null {
  const input = object(value);
  if (!input) return null;
  const visibility = text(input.visibility);
  if (!["device", "user", "project", "global"].includes(visibility)) return null;
  const projectIds = Array.isArray(input.project_ids) ? input.project_ids.filter((item): item is string => typeof item === "string") : [];
  const deviceIds = Array.isArray(input.device_ids) ? input.device_ids.filter((item): item is string => typeof item === "string") : [];
  return {
    visibility: visibility as ScopeEnvelope["visibility"],
    ...(projectIds.length ? { project_ids: projectIds } : {}),
    ...(text(input.user_id) ? { user_id: text(input.user_id) } : {}),
    ...(deviceIds.length ? { device_ids: deviceIds } : {}),
    ...(text(input.tenant_id) ? { tenant_id: text(input.tenant_id) } : {}),
  };
}

function sourceIdentities(record: GovernanceRecord): string[] {
  const identities = new Set<string>();
  for (const source of record.source_refs) {
    const session = text(source.session_id);
    const task = text(source.task_id);
    if (session && task) identities.add(`${session}:${task}`);
    else if (session) identities.add(`session:${session}`);
    else if (task) identities.add(`task:${task}`);
  }
  return [...identities];
}

function projectIds(scopeValue: ScopeEnvelope): string[] {
  return [...(scopeValue.project_ids ?? [])].map(item => item.trim()).filter(Boolean);
}

function digestLike(value: unknown): boolean {
  const result = text(value);
  return /^sha256:[a-f0-9]{64}$/iu.test(result) || /^[a-f0-9]{64}$/iu.test(result);
}


export function validateVerdict(input: unknown, context: VerdictValidationContext): VerdictValidation {
  const value = object(input);
  const reasons: string[] = [];
  if (!value) return { allowed: false, reasons: ["verdict must be an object"] };

  if (text(value.schema_version) !== VERDICT_SCHEMA) reasons.push("verdict schema_version is unsupported");
  if (text(value.candidate_id) !== context.candidate.id) reasons.push("verdict candidate_id does not match candidate");
  if (text(value.candidate_digest) !== context.candidate.content_digest) reasons.push("verdict candidate_digest does not match candidate");
  if (Number(value.candidate_version) !== context.candidate.version) reasons.push("verdict candidate_version does not match candidate");
  if (!text(value.contract_id)) reasons.push("verdict contract_id is required");
  if (text(value.contract_version) !== CONTRACT_VERSION) reasons.push("verdict contract_version is unsupported");

  const expiresAt = text(value.contract_expires_at ?? value.expires_at);
  if (expiresAt) {
    if (!iso(expiresAt)) reasons.push("verdict contract_expires_at is malformed");
    else if (Date.parse(expiresAt) <= Date.parse(context.now ?? new Date().toISOString())) reasons.push("verdict contract has expired");
  }

  const verifier = text(value.verifier);
  const trusted = context.trustedVerifiers;
  const verifierAllowed = verifier === "craft-eval"
    || (verifier.startsWith("external:") && verifier.length > "external:".length);
  if (!verifierAllowed) reasons.push("verifier must be craft-eval or external:<id>");
  if (verifierAllowed && trusted !== undefined && verifier !== "craft-eval" && !trusted.includes(verifier)) {
    reasons.push("external verifier is not in the trusted verifier registry");
  }
  // shortcut: a local evaluator can attest its own report, but that is never independent; enable only when no trust root is configured
  const attestationMode = text(value.attestation_mode);
  const selfAttested = attestationMode === "local_self_attested";
  if (attestationMode !== "" && !selfAttested) reasons.push("attestation_mode is unsupported");
  if (value.independent !== undefined && typeof value.independent !== "boolean") reasons.push("verdict independent must be a boolean");
  // An independent claim is only meaningful when a verifier key signed it.
  // Without this, omitting attestation_mode let a caller assert independence.
  if (value.independent === true && (value.verifier_signature === undefined || value.verifier_key_id === undefined)) {
    reasons.push("independent verdict requires a signed verifier identity");
  }
  if (selfAttested) {
    if (trusted !== undefined) reasons.push("local_self_attested verdict is disabled by the configured trust root");
    if (value.independent !== false) reasons.push("local_self_attested verdict must set independent=false");
    if (verifier !== "craft-eval") reasons.push("local_self_attested verdict requires the craft-eval verifier label");
    if (value.verifier_signature !== undefined || value.verifier_key_id !== undefined) {
      reasons.push("local_self_attested verdict must not carry a signature");
    }
  }

  if (value.verified !== true) reasons.push("verdict verified must be true");
  if (value.report_passed !== true) reasons.push("verdict report_passed must be true");
  if (!text(value.evidence_ref)) reasons.push("verdict evidence_ref is required");
  if (!digestLike(value.evidence_digest)) reasons.push("verdict evidence_digest must be sha256");
  if (!iso(value.evaluated_at)) reasons.push("verdict evaluated_at must be an ISO timestamp");

  const evaluatorSession = text(value.evaluator_session_id);
  const evaluatorTask = text(value.evaluator_task_id);
  const sourceSession = text(value.source_session_id);
  const sourceTask = text(value.source_task_id);
  if (!evaluatorSession || !evaluatorTask) reasons.push("evaluator session/task identity is required");
  if (!sourceSession || !sourceTask) reasons.push("verdict source session/task identity is required");
  const evaluatorReport = verifier === "craft-eval" && text(value.contract_id).startsWith("craft-eval:");
  if (!evaluatorReport && evaluatorSession && sourceSession && evaluatorSession === sourceSession) reasons.push("evaluator session must be independent from source session");
  if (!evaluatorReport && evaluatorTask && sourceTask && evaluatorTask === sourceTask) reasons.push("evaluator task must be independent from source task");
  const sourceIdentity = sourceSession && sourceTask ? `${sourceSession}:${sourceTask}` : "";
  const candidateSources = sourceIdentities(context.candidate);
  if (!evaluatorReport && sourceIdentity && candidateSources.includes(sourceIdentity)
    && (evaluatorSession === sourceSession || evaluatorTask === sourceTask)) reasons.push("verdict evaluator reuses candidate source identity");
  if (!sourceIdentity && candidateSources.length === 0) reasons.push("candidate source identity is unavailable");

  const gates = object(value.gates);
  if (!gates) reasons.push("verdict gates are required");
  else {
    if (!finiteInteger(gates.scope_leak_count) || gates.scope_leak_count !== 0) reasons.push("scope_leak_count must be zero");
    if (!finiteInteger(gates.unsupported_claim_rate_max) || gates.unsupported_claim_rate_max !== 0) {
      reasons.push("unsupported_claim_rate_max must be zero");
    }
  }

  const signatureResult = verifySignedVerdict(value, context);
  if (value.verifier_signature !== undefined || value.verifier_key_id !== undefined) {
    if (!signatureResult.allowed) {
      reasons.push(...signatureResult.reasons);
      return { allowed: false, reasons };
    }
  }

  const verdictScope = scope(value.scope_envelope);
  if (!verdictScope) reasons.push("verdict scope_envelope is invalid");
  else if (context.target === "project") {
    if (verdictScope.visibility !== "project") reasons.push("project verdict must use project visibility");
    const candidateProjects = projectIds(context.candidate.scope_envelope);
    if (!projectIds(verdictScope).some(id => candidateProjects.includes(id))) reasons.push("project verdict scope does not match candidate project");
  } else if (verdictScope.visibility !== "global") {
    reasons.push("global verdict must use global visibility");
  }

  if (reasons.length) return { allowed: false, reasons };
  return { allowed: true, reasons: [], verdict: value as unknown as EvaluationVerdict };
}


function stableCanonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableCanonical).join(",") + "]";
  const row = value as Record<string, unknown>;
  return "{" + Object.keys(row).sort().map(key => JSON.stringify(key) + ":" + stableCanonical(row[key])).join(",") + "}";
}

function verdictSignaturePayload(value: JsonObject): string {
  const { verifier_signature, ...rest } = value as unknown as EvaluationVerdict & { verifier_signature: string };
  return stableCanonical(rest);
}

export function verifySignedVerdict(value: JsonObject, context: VerdictValidationContext, trustedMap?: ReadonlyMap<string, TrustedVerifier>): VerdictValidation {
  const reasons: string[] = [];
  const verifierKey = text(value.verifier_key_id);
  const verifier = text(value.verifier);
  const signature = text(value.verifier_signature);
  const reportDigest = text(value.report_artifact_digest);
  const envDigest = text(value.evaluation_environment_digest);
  const budgetDigest = text(value.budget_digest);
  if (!verifierKey) reasons.push("verifier_key_id is required for signed verdict");
  if (!signature) reasons.push("verifier_signature is required for signed verdict");
  if (!reportDigest) reasons.push("report_artifact_digest is required for signed verdict");
  if (!envDigest) reasons.push("evaluation_environment_digest is required for signed verdict");
  if (!budgetDigest) reasons.push("budget_digest is required for signed verdict");
  if (reasons.length) return { allowed: false, reasons };
  const trusted = context.trustedVerifiers ?? [...TRUSTED_VERIFIERS.keys()];
  const map = trustedMap ?? TRUSTED_VERIFIERS;
  const trustedVerifier = map.get(verifierKey);

  if (!trustedVerifier) {
    reasons.push("verifier key " + verifierKey + " is not registered");
    return { allowed: false, reasons };
  }
  if (trustedVerifier.verifier !== verifier) {
    reasons.push("verifier_key_id does not match verifier");
    return { allowed: false, reasons };
  }
  if (context.trustedVerifiers !== undefined && !trusted.includes(verifierKey)) {
    reasons.push("verifier key is not in the trusted verifier registry");
    return { allowed: false, reasons };
  }
  if (!/^sha256:[a-f0-9]{64}$/iu.test(reportDigest)) reasons.push("report_artifact_digest must be sha256");
  if (!/^sha256:[a-f0-9]{64}$/iu.test(envDigest)) reasons.push("evaluation_environment_digest must be sha256");
  if (!/^sha256:[a-f0-9]{64}$/iu.test(budgetDigest)) reasons.push("budget_digest must be sha256");
  if (reasons.length) return { allowed: false, reasons };
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey(trustedVerifier.public_key_pem);
  } catch {
    reasons.push("trusted verifier public key is malformed");
    return { allowed: false, reasons };
  }
  const payload = verdictSignaturePayload(value);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) {
    reasons.push("verifier_signature is not valid base64");
    return { allowed: false, reasons };
  }
  const signatureBuffer = Buffer.from(signature, "base64");
  const verified = verify("sha256", Buffer.from(payload, "utf8"), publicKey, signatureBuffer);
  if (!verified) reasons.push("verifier_signature verification failed");
  if (reasons.length) return { allowed: false, reasons };
  return { allowed: true, reasons: [], verdict: value as unknown as EvaluationVerdict };
}

export function verifySignedApproval(value: ApprovalSignature, trustedApprovers: ReadonlyMap<string, TrustedVerifier> = TRUSTED_APPROVERS): VerdictValidation {
  if (!value || Object.keys(value).length === 0) return { allowed: true, reasons: [], verdict: undefined };

  const reasons: string[] = [];
  const approver = value && typeof value === "object" && !Array.isArray(value) ? (value as ApprovalSignature) : undefined;
  const keyId = approver ? text(approver.approver_key_id) : "";
  const signature = approver ? text(approver.approval_signature) : "";
  const approvedAt = approver ? text(approver.approved_at) : "";
  const expiresAt = approver ? text(approver.expires_at ?? "") : "";
  if (!keyId) reasons.push("approver_key_id is required for signed approval");
  if (!signature) reasons.push("approval_signature is required for signed approval");
  if (!approvedAt) reasons.push("approved_at is required for signed approval");
  if (!iso(approvedAt)) reasons.push("approved_at must be an ISO timestamp");
  if (expiresAt && !iso(expiresAt)) reasons.push("expires_at must be an ISO timestamp");
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) reasons.push("approval has expired");
  if (reasons.length) return { allowed: false, reasons };
  const trusted = trustedApprovers.get(keyId);
  if (!trusted) {
    reasons.push("approver key " + keyId + " is not registered");
    return { allowed: false, reasons };
  }
  if (trusted.verifier !== value.approver) {
    reasons.push("approver_key_id does not match approver");
    return { allowed: false, reasons };
  }
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey(trusted.public_key_pem);
  } catch {
    reasons.push("trusted approver public key is malformed");
    return { allowed: false, reasons };
  }
  const payload = stableCanonical({
    approver: value.approver,
    approver_key_id: value.approver_key_id,
    approved_scope: value.approved_scope,
    approved_at: value.approved_at,
    ...(value.expires_at === undefined ? {} : { expires_at: value.expires_at }),
  });
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) {
    reasons.push("approval_signature is not valid base64");
    return { allowed: false, reasons };
  }
  const signatureBuffer = Buffer.from(signature, "base64");
  const verified = verify("sha256", Buffer.from(payload, "utf8"), publicKey, signatureBuffer);
  if (!verified) reasons.push("approval_signature verification failed");
  if (reasons.length) return { allowed: false, reasons };
  return { allowed: true, reasons: [], verdict: undefined };
}
