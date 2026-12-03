import { randomUUID } from "node:crypto";
import type { CraftService } from "./craft-service.ts";
import type { JsonObject } from "../infrastructure/store.ts";
import { stableDigest } from "../digest.ts";

type CloseoutAction = "run" | "get" | "resume";
const COMPONENTS = ["memory", "knowledge", "experience", "notes"] as const;
export type SessionCloseoutOwners = Pick<CraftService,
  "store"> & {
  scopeIdentityResolveProject(args: JsonObject): JsonObject;
  memoryMaintenanceRun(args: JsonObject): JsonObject;
  memoryGovernance: { governanceTasks(args: JsonObject): JsonObject };
  memoryPromotionRun(args: JsonObject): JsonObject;
  memoryMaintenanceSchedule(args: JsonObject): JsonObject;
  knowledgeClaimList(args: JsonObject): JsonObject;
  knowledgeAutoReview(args: JsonObject): JsonObject;
  experienceProcedureList(args: JsonObject): JsonObject;
  experienceLearningEvaluationList(args: JsonObject): JsonObject;
  craftNotesScopedQualificationRun(args: JsonObject): JsonObject;
};

function recordSummary(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function numberField(value: JsonObject, key: string): number {
  return Number.isSafeInteger(value[key]) && Number(value[key]) >= 0 ? Number(value[key]) : 0;
}

function safeCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_.:-]{0,79}$/iu.test(value) ? value : undefined;
}

function summarizeMemoryScope(service: SessionCloseoutOwners, scopeKind: string, scopeId: string, projectRoot?: string): JsonObject {
  const scope = { scope_kind: scopeKind, scope_id: scopeId };
  const maintenance = service.memoryMaintenanceRun({ stage: "review", ...scope });
  const governance = service.memoryGovernance.governanceTasks(scope);
  const promotion = scopeKind === "project" && projectRoot
    ? service.memoryPromotionRun({ project_scope_id: scopeId, project_root: projectRoot, limit: 100 }) : { items: [] };
  const findings = Array.isArray(maintenance.findings) ? maintenance.findings as JsonObject[] : [];
  const candidates = Array.isArray(governance.candidates) ? governance.candidates as JsonObject[] : [];
  const corrections = Array.isArray(governance.corrections) ? governance.corrections as JsonObject[] : [];
  const promotionItems = Array.isArray(promotion.items) ? promotion.items as JsonObject[] : [];
  return {
    status: candidates.some(item => item.status === "conflict_pending") || findings.length || corrections.length ? "waiting_for_user" : "checked",
    findings: findings.map(item => ({ kind: item.kind, memory_id: item.memory_id })),
    candidates: candidates.map(item => ({ candidate_id: item.id, version: item.version, status: item.status })),
    corrections: corrections.map(item => ({ task_id: item.id, version: item.version, status: item.status })),
    promotion: promotionItems.map(item => ({ work_id: item.work_id, candidate_id: item.candidate_id, status: item.status,
      ...(safeCode(item.reason) ? { reason: safeCode(item.reason) } : {}) })),
    maintenance_status: maintenance.status ?? "completed",
  };
}

function summarizeKnowledgeScope(service: SessionCloseoutOwners, scopeKind: string, scopeId: string): JsonObject {
  const scope = { scope_kind: scopeKind, scope_id: scopeId };
  const listed = service.knowledgeClaimList({ ...scope, limit: 1_000 });
  const claims = Array.isArray(listed.claims) ? listed.claims as JsonObject[] : [];
  const reviewed = claims.length ? service.knowledgeAutoReview({ ...scope, claim_ids: claims.map(claim => String(claim.id)), auto_promote: true }) : { assessments: [] };
  const assessments = Array.isArray(reviewed.assessments) ? reviewed.assessments as JsonObject[] : [];
  return {
    status: assessments.some(item => ["eligible", "revalidation_required", "needs_review", "evaluation_required", "conflict", "waiting_for_user"].includes(String(item.verdict))) ? "waiting_for_user" : "checked",
    claims: claims.length,
    assessments: assessments.map(item => ({ claim_id: item.claim_id, ...(Number.isSafeInteger(item.claim_version) ? { claim_version: item.claim_version } : {}), verdict: item.verdict,
      promoted: item.promoted === true, reasons: Array.isArray(item.reasons) ? item.reasons.map(safeCode).filter(Boolean) : [] })),
    promoted: assessments.filter(item => item.verdict === "promoted").length,
    auto_promote: reviewed.auto_promote === true,
  };
}

function summarizeExperienceScope(service: SessionCloseoutOwners, scopeKind: string, scopeId: string): JsonObject {
  const scopeKey = `${scopeKind}:${scopeId}`;
  const procedures = service.experienceProcedureList({ scope: scopeKey, limit: 1_000 });
  const evaluations = service.experienceLearningEvaluationList({ limit: 1_000, program_memory_scope_id: scopeKey });
  const items = Array.isArray(procedures.procedures) ? procedures.procedures as JsonObject[] : [];
  const procedureIds = new Set(items.map(item => String(item.id ?? item.procedure_id ?? "")).filter(Boolean));
  const dispatches = (Array.isArray(evaluations.dispatches) ? evaluations.dispatches as JsonObject[] : [])
    .filter(item => Boolean(item) && procedureIds.has(String(item.procedure_id ?? "")));
  return {
    status: dispatches.length ? "evaluation_pending" : "checked",
    procedures: items.map(item => ({ procedure_id: item.procedure_id ?? item.id, version: item.procedure_version ?? item.version, lifecycle: item.lifecycle, routeable: item.routeable })),
    evaluations: dispatches.map(item => ({ dispatch_id: item.id, stage: item.stage, status: item.status })),
  };
}

function summarizeNotes(service: SessionCloseoutOwners, scopeKind: string, scopeId: string): JsonObject {
  const result = service.craftNotesScopedQualificationRun({ scope_kind: scopeKind, scope_id: scopeId, limit: 100 });
  const items = Array.isArray(result.items) ? result.items as JsonObject[] : [];
  return {
    status: numberField(result, "qualified") > 0 ? "waiting_for_user" : "checked",
    processed: numberField(result, "processed"),
    qualified: numberField(result, "qualified"),
    waiting: numberField(result, "waiting"),
    rejected: numberField(result, "rejected"),
    candidates: items.map(item => ({ note_id: item.note_id, status: item.status, reason: safeCode(item.reason) ?? "other" })),
  };
}

function scopeSummaries<T>(scopes: Array<{ kind: string; id: string }>, summarize: (kind: string, id: string) => T): JsonObject {
  const result: JsonObject = {};
  for (const scope of scopes) {
    try { result[scope.kind] = summarize(scope.kind, scope.id); }
    catch (error) { result[scope.kind] = { status: "failed", error: safeError(error) }; }
  }
  return result;
}

function projectScope(service: SessionCloseoutOwners, args: JsonObject): { id: string; root: string } {
  const projectRoot = typeof args.project_root === "string" ? args.project_root.trim() : "";
  if (!projectRoot) throw new Error("project_root is required for Session Closeout");
  const identity = recordSummary(service.scopeIdentityResolveProject({ project_root: projectRoot }).identity);
  const scope = recordSummary(identity.canonical_scope);
  if (scope.kind !== "project" || typeof scope.id !== "string" || !scope.id) throw new Error("Project identity is unavailable for Session Closeout");
  return { id: scope.id, root: projectRoot };
}

function componentOperations(service: SessionCloseoutOwners, scopeId: string, projectRoot: string, args: JsonObject): Record<(typeof COMPONENTS)[number], () => JsonObject> {
  const owned = service;
  const scopes: Array<{ kind: string; id: string }> = [{ kind: "project", id: scopeId }];
  const userScopeId = typeof args.user_scope_id === "string" ? args.user_scope_id.trim() : "";
  if (userScopeId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(userScopeId)) throw new Error("user_scope_id must be a bounded identity");
  if (userScopeId) scopes.push({ kind: "user", id: userScopeId });
  const combine = (members: JsonObject): JsonObject => {
    const failed = Object.values(members).some(value => recordSummary(value).status === "failed");
    const notRun = Object.values(members).some(value => recordSummary(value).status === "not_run");
    const pendingEvaluation = Object.values(members).some(value => recordSummary(value).status === "evaluation_pending");
    const waiting = Object.values(members).some(value => recordSummary(value).status === "waiting_for_user");
    return { status: failed ? "failed" : pendingEvaluation ? "evaluation_pending" : waiting ? "waiting_for_user" : notRun ? "partially_checked" : "checked", scopes: members };
  };
  return {
    memory: () => {
      const members = scopeSummaries(scopes, (kind, id) => summarizeMemoryScope(owned, kind, id, kind === "project" ? projectRoot : undefined));
      if (args.session_id) {
        const scope = recordSummary(members.project);
        const host = args.session_host === "claude" ? "claude" : "codex";
        const sessionId = String(args.session_id).trim();
        const leaseId = `hook-memory-${stableDigest({ host, member: "memory", session_id: sessionId }).slice(-32)}`;
        try {
          const scheduled = owned.memoryMaintenanceSchedule({ stage: "light", lease_id: leaseId });
          const receipt = recordSummary(scheduled.receipt);
          scope.archive_maintenance = { status: scheduled.status ?? "completed", request_ref: receipt.run_id ?? `scheduled_${leaseId}`,
            idempotent: scheduled.idempotent === true, shared_with_session_end: true };
        } catch (error) {
          scope.status = "failed";
          scope.archive_maintenance = { status: "failed", error: safeError(error) };
        }
      }
      return combine(members);
    },
    knowledge: () => combine(scopeSummaries(scopes, (kind, id) => summarizeKnowledgeScope(owned, kind, id))),
    experience: () => combine(scopeSummaries(scopes, (kind, id) => summarizeExperienceScope(owned, kind, id))),
    notes: () => combine(scopeSummaries(scopes, (kind, id) => kind === "user"
      ? { status: "not_run", reason: "user_scope_attribution_unavailable" }
      : summarizeNotes(owned, kind, id))),
  };
}

function run(service: SessionCloseoutOwners, args: JsonObject): JsonObject {
  const { id: scopeId, root: projectRoot } = projectScope(service, args);
  const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
  const sessionHost = args.session_host === "claude" ? "claude" : "codex";
  const suppliedRequestId = typeof args.request_id === "string" ? args.request_id.trim() : "";
  if (suppliedRequestId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(suppliedRequestId)) throw new Error("request_id must be a bounded identifier");
  const runId = suppliedRequestId || (sessionId
    ? `session_closeout_${stableDigest({ scope: scopeId, host: sessionHost, session_id: sessionId }).slice(-32)}`
    : randomUUID());
  const existing = service.store.find("session_closeout_run", runId);
  if (existing) {
    if (existing.scope_id !== scopeId) throw new Error("Session Closeout request identity conflict");
    return existing.report as JsonObject;
  }

  const results: Record<string, JsonObject> = {};
  const operations = componentOperations(service, scopeId, projectRoot, args);
  for (const component of COMPONENTS) results[component] = operations[component]();

  const report: JsonObject = {
    run_id: runId,
    status: COMPONENTS.some(component => ["failed", "partially_checked"].includes(String(results[component]?.status))) ? "partial" : "completed",
    scope: { kind: "project", id: scopeId },
    components: results,
    raw_content_stored: false,
    created_at: new Date().toISOString(),
  };
  service.store.create("session_closeout_run", runId, { id: runId, run_id: runId, scope_id: scopeId, report, raw_content_stored: false });
  return report;
}

function resume(service: SessionCloseoutOwners, args: JsonObject): JsonObject {
  const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
  if (!runId) throw new Error("run_id is required");
  const { id: scopeId, root: projectRoot } = projectScope(service, args);
  const record = service.store.find("session_closeout_run", runId);
  if (!record || record.scope_id !== scopeId || !record.report || typeof record.report !== "object") throw new Error("Unknown closeout run");
  const prior = record.report as JsonObject;
  const components = recordSummary(prior.components);
  const operations = componentOperations(service, scopeId, projectRoot, args);
  for (const component of COMPONENTS) {
    if (recordSummary(components[component]).status !== "failed") continue;
    components[component] = operations[component]();
  }
  const report: JsonObject = { ...prior,
    status: COMPONENTS.some(component => ["failed", "partially_checked"].includes(String(recordSummary(components[component]).status))) ? "partial" : "completed",
    components, resumed_at: new Date().toISOString(),
  };
  service.store.save("session_closeout_run", runId, { ...record, scope_id: scopeId, report, raw_content_stored: false });
  return report;
}

export function sessionCloseout(service: SessionCloseoutOwners, args: JsonObject): JsonObject {
  const action = args.action as CloseoutAction;
  if (action === "run") return run(service, args);
  if (action === "resume") return resume(service, args);
  if (action !== "get") throw new Error("action must be run, get or resume");
  const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
  if (!runId) throw new Error("run_id is required");
  const { id: scopeId } = projectScope(service, args);
  const record = service.store.find("session_closeout_run", runId);
  if (!record || record.scope_id !== scopeId || !record.report || typeof record.report !== "object") throw new Error("Unknown closeout run");
  return record.report as JsonObject;
}
