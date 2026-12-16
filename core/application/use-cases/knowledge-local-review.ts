/**
 * Local weak-trust completion for Knowledge.
 *
 * The strong path needs a controlled paired host-task assessment. That is
 * correct for a shared or published knowledge base, but it cannot run inside a
 * single local checkout, which used to leave every Hook-captured rule as a
 * permanent candidate. This use case supplies the missing local step:
 *
 *   candidate Claim -> deterministic retrieval self-check -> local attestation
 *   -> auto-review promotion -> Context recall
 *
 * The check is deliberately *not* a task-effect measurement. It records that
 * the exact Claim revision is reachable inside its own scope, and the receipt
 * says so (`attestation_mode: local_self_attested`, `independent: false`,
 * `effect_scope: retrieval_only`). It is disabled whenever a trust root is
 * configured through `CRAFT_TRUSTED_EVALUATORS`.
 */
import type { JsonObject } from "../../infrastructure/store.ts";
import {
  KNOWLEDGE_LOCAL_ATTESTATION_MODE, KNOWLEDGE_LOCAL_ATTESTATION_POLICY, KNOWLEDGE_LOCAL_EVALUATOR,
  knowledgeLocalAttestationDigest, knowledgeLocalAttestationId, knowledgeLocalEffectivenessRun,
  knowledgeLocalRunId, knowledgeLocalSelfAttestedEnabled,
} from "@craft/capability-knowledge/local-self-attestation";
import { stableDigest } from "craft-common-base/digest";

export const KNOWLEDGE_LOCAL_CHECK_TOP_K = 3;
export const KNOWLEDGE_LOCAL_REVIEW_LIMIT = 25;

type LocalKnowledgeService = {
  readonly store: {
    find(kind: string, id: string, version?: number, hydrate?: boolean): JsonObject | null;
    list(kind: string, limit: number, predicate?: (record: JsonObject) => boolean, hydrate?: boolean): JsonObject[];
    create(kind: string, id: string, payload: JsonObject): JsonObject;
  };
  wikiContextCompile(args: JsonObject): JsonObject;
  knowledgeAutoReviewKernel: { assess(args: JsonObject): JsonObject };
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function claimRef(claim: JsonObject): JsonObject {
  return { claim_id: String(claim.id), claim_version: Number(claim.version),
    identity_digest: claim.identity_digest ?? null, content_digest: claim.content_digest ?? null };
}

function sourceRef(claim: JsonObject, source: JsonObject): JsonObject {
  return { claim_id: claim.id, source_id: source.id, source_version: source.version,
    source_digest: source.content_digest ?? null, source_status: source.status ?? null, source_trust: source.trust ?? null };
}

function claimable(service: LocalKnowledgeService, claim: JsonObject, now: number): { source: JsonObject; content: string; evidenceRefs: JsonObject[] } | null {
  if (claim.status !== "candidate") return null;
  if (typeof claim.source_id !== "string") return null;
  const source = service.store.find("knowledge_source", claim.source_id);
  if (!source || source.status !== "active" || source.trust === "untrusted") return null;
  if (claim.valid_until && Date.parse(String(claim.valid_until)) < now) return null;
  // Claims whose body lives only in the content store are left to the worker's
  // hydrated path rather than guessed at from an unavailable reference.
  if (typeof claim.content !== "string" || !claim.content.trim()) return null;
  const content = claim.content;
  if (!/[\p{L}\p{N}]/u.test(content)) return null;
  const evidenceIds = Array.isArray(claim.evidence_ids) ? claim.evidence_ids.map(String).sort() : [];
  if (!evidenceIds.length) return null;
  const evidenceRefs: JsonObject[] = [];
  for (const evidenceId of evidenceIds) {
    const evidence = service.store.find("evidence", evidenceId);
    if (!evidence) return null;
    evidenceRefs.push({ id: evidence.id, version: evidence.version });
  }
  return { source, content, evidenceRefs };
}

/** Run one deterministic retrieval self-check and persist run + attestation. */
export function ensureLocalKnowledgeAttestation(service: LocalKnowledgeService, claim: JsonObject,
  env: NodeJS.ProcessEnv = process.env): JsonObject | null {
  if (!knowledgeLocalSelfAttestedEnabled(env)) return null;
  if (knowledgeLocalEffectivenessRun(service.store as never, claim, env)) return null;
  const now = Date.now();
  const material = claimable(service, claim, now);
  if (!material) return null;
  const { source, content, evidenceRefs } = material;
  const bundleId = `knowledge_local_check_${stableDigest({ claim_id: claim.id, claim_version: claim.version,
    content_digest: claim.content_digest ?? null }).slice(-40)}`;
  let compiled: JsonObject;
  try {
    compiled = service.wikiContextCompile({ query: content, scope: String(claim.scope),
      max_items: KNOWLEDGE_LOCAL_CHECK_TOP_K, max_chars: 100_000, candidate_claim_ids: [String(claim.id)],
      bundle_id: bundleId });
  } catch { return null; }
  const included = Array.isArray(compiled.included) ? compiled.included as JsonObject[] : [];
  const hitIndex = included.findIndex(item => item.claim_id === claim.id);
  if (hitIndex < 0) return null;
  const runId = knowledgeLocalRunId(claim);
  const attestationId = knowledgeLocalAttestationId(claim);
  // The run names its attestation so verification never has to guess which
  // receipt belongs to it; both ids derive from the Claim revision, so this is
  // not circular.
  const identity = { mode: "candidate_shadow", case_ids: [], candidate_claim_refs: [claimRef(claim)],
    candidate_source_refs: [sourceRef(claim, source)], top_k: KNOWLEDGE_LOCAL_CHECK_TOP_K, now: null,
    policy: KNOWLEDGE_LOCAL_ATTESTATION_POLICY, local_attestation_id: attestationId };
  const existingRun = service.store.find("knowledge_evaluation_run", runId);
  const run = existingRun ?? service.store.create("knowledge_evaluation_run", runId, { ...identity,
    identity_digest: stableDigest(identity), case_refs: [], results: [], status: "eligible",
    metrics: { recall: 1, evidence_coverage: 1, candidate_leaks: 0, candidate_precision: 1, candidate_recall: 1,
      provenance_eligible: false, local_retrieval_eligible: true, effect_scope: "retrieval_only" },
    attestation_mode: KNOWLEDGE_LOCAL_ATTESTATION_MODE, independent: false,
    local_attestation_id: attestationId,
    evaluation_channel: "local_retrieval_self_check", changes_routing: false });
  const existing = service.store.find("knowledge_local_attestation", attestationId);
  if (existing) return existing;
  const body: JsonObject = {
    policy: KNOWLEDGE_LOCAL_ATTESTATION_POLICY,
    claim_id: claim.id, claim_version: claim.version,
    claim_identity_digest: claim.identity_digest ?? null, claim_content_digest: claim.content_digest ?? null,
    scope: claim.scope, source_id: source.id, source_version: source.version, source_digest: source.content_digest ?? null,
    evidence_refs: evidenceRefs,
    retrieval: { query_digest: stableDigest(content), included: true, top_k: KNOWLEDGE_LOCAL_CHECK_TOP_K, matched_rank: hitIndex + 1,
      bundle_id: bundleId, context_digest: (compiled.bundle as JsonObject | undefined)?.context_digest ?? null },
    run_id: run.id, run_version: run.version, run_digest: stableDigest(run),
    attestation_mode: KNOWLEDGE_LOCAL_ATTESTATION_MODE, independent: false,
    evaluator: KNOWLEDGE_LOCAL_EVALUATOR, status: "eligible",
  };
  return service.store.create("knowledge_local_attestation", attestationId, {
    ...body, identity_digest: knowledgeLocalAttestationDigest(body),
    checked_at: new Date(now).toISOString(), content_free: true,
  });
}

/** One bounded review pass over the candidate Claims of one scope. */
export function runLocalKnowledgeReview(service: LocalKnowledgeService, scopeKind: string, scopeId: string,
  args: JsonObject = {}, env: NodeJS.ProcessEnv = process.env): JsonObject {
  const requested = args.limit === undefined ? KNOWLEDGE_LOCAL_REVIEW_LIMIT : Number(args.limit);
  const limit = Number.isSafeInteger(requested) ? Math.min(Math.max(requested, 1), 100) : KNOWLEDGE_LOCAL_REVIEW_LIMIT;
  const scopeKey = `${scopeKind}:${scopeId}`;
  const candidates = service.store.list("knowledge_claim", 10_000,
    claim => claim.status === "candidate" && claim.scope === scopeKey).slice(0, limit);
  const attested: string[] = [];
  for (const claim of candidates) {
    try { if (ensureLocalKnowledgeAttestation(service, claim, env)) attested.push(String(claim.id)); }
    catch { /* one unpromotable Claim must not block the pass */ }
  }
  if (!candidates.length) return { scope: scopeKey, assessed: 0, attested: 0 };
  const result = service.knowledgeAutoReviewKernel.assess({ scope_kind: scopeKind, scope_id: scopeId,
    claim_ids: candidates.map(claim => String(claim.id)), ...(args.now === undefined ? {} : { now: args.now }),
    ...(args.auto_promote === undefined ? {} : { auto_promote: args.auto_promote }) });
  return { scope: scopeKey, attested: attested.length, ...result };
}

/** Review every active project scope, for the background worker and Stop hook. */
export function runLocalKnowledgeReviewAll(service: LocalKnowledgeService, args: JsonObject = {},
  env: NodeJS.ProcessEnv = process.env): JsonObject {
  if (!knowledgeLocalSelfAttestedEnabled(env)) throw new Error("scope_kind and scope_id are required");
  const scopeLimit = args.scope_limit === undefined ? 10 : Number(args.scope_limit);
  const scopes = service.store.list("scope_alias", 10_000,
    alias => alias.status === "active" && (alias.scope as JsonObject | undefined)?.kind === "project", false)
    .map(alias => alias.scope as JsonObject)
    .filter((scope, index, all) => all.findIndex(other => stableDigest(other) === stableDigest(scope)) === index)
    .slice(0, Number.isSafeInteger(scopeLimit) ? Math.min(Math.max(scopeLimit, 1), 50) : 10);
  const results: JsonObject[] = [];
  for (const scope of scopes) {
    // Claim scopes carry `project:<id>`; the kernel matches the bare id.
    const bareId = String(scope.id).replace(/^project:/u, "");
    try { results.push(runLocalKnowledgeReview(service, String(scope.kind), bareId, args, env)); }
    catch { /* an unwritable scope must not stop the other scopes */ }
  }
  const promoted = results.reduce((total, item) => total + (Array.isArray(item.assessments)
    ? (item.assessments as JsonObject[]).filter(entry => entry.promoted === true).length : 0), 0);
  return { scopes: results.length, promoted, local_self_attestation: true, results };
}
