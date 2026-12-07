import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";

import { validateContentBody } from "../infrastructure/content-store.ts";
import type { CraftPaths } from "../infrastructure/paths.ts";
import { currentActivation, projectGlobalPolicy, rollbackActivation, saveProjectGlobalPolicy } from "./activation.ts";
import { activateGlobal } from "./activation.ts";
import { buildDreamingReport } from "./dreaming.ts";
import { evaluateMetaEvolutionProposal } from "./meta-evolution.ts";
import { buildPairedAcceptanceReport } from "../self-evolution-acceptance.ts";
import { accumulateCandidate, feedback, getRecord, listSelfEvolutionRecords, promoteProject, search } from "./governance.ts";
import { feedbackGlobal, promoteGlobalCurrent, qualifyGlobalCandidate, resolveGlobalRollback, restoreGlobalRollback, startGlobalCanary } from "./global.ts";
import { confirmNote, createNote, listNotes, revokeNote } from "./notes-subject.ts";
import { activateScenario, ensureBuiltinScenarios, listScenarios, matchScenario, registerScenario, retireScenario } from "./scenario.ts";
import { FileGovernanceStore, globalGovernancePath, projectGovernancePath } from "./storage.ts";
import { deriveAssetKind, normalizeTaskTrace, traceDigest, traceFeatures } from "./task-trace.ts";
import { hasSuccessfulUse, recordUse, type UseOutcome, type UseStage } from "./use-ledger.ts";
import type { AssetDomain, AssetKind, AssetRef, EvaluationVerdict, GovernanceRecord, JsonObject, NoteSubjectType, ScopeEnvelope, SelfEvolutionReceipt, TaskTrace } from "./types.ts";
import { isAssetKind } from "./types.ts";
import { normalizeScope, scopesCompatible } from "./world-model.ts";
import { activateWorldEntity, confirmWorldEntity, getWorldEntity, linkWorldEntities, listWorldEntities, mergeWorldEntities, registerWorldEntity, resolveWorldEntity, restoreWorldRelation, revokeWorldEntity, revokeWorldRelation, rollbackWorldEntity } from "./world-model.ts";

export interface ProjectBinding { readonly key_id: string; readonly secret: string; readonly scope_id: string; }
type ToolHandler = (args: JsonObject) => JsonObject;
const CONTEXT_CACHE = new Map<string, { readonly mtimeMs: number; readonly value: SelfEvolutionReceipt }>();
const CONTEXT_CACHE_LIMIT = 128;
const PROJECT_REUSABLE = new Set(["project_current", "project_confirmed"]);
const GLOBAL_REUSABLE = new Set(["global_current"]);

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function object(value: unknown): JsonObject { return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {}; }
function array(value: unknown): readonly unknown[] { return Array.isArray(value) ? value : []; }
function requiredText(value: unknown, field: string): string { const result = text(value); if (!result) throw new Error(`${field} is required`); return result; }
function strings(value: unknown): string[] { return array(value).map(item => text(item)).filter(Boolean); }
function sourceRefs(value: unknown): JsonObject[] { return array(value).filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item)); }
function json(value: unknown): JsonObject { return value as JsonObject; }

export function assertProjectBinding(args: JsonObject): ProjectBinding {
  if (args.evolution_binding_verified === true) {
    const scope = object(args.scope);
    const scope_id = text(args.project_scope_id) || text(args.scope_id) || text(scope.id) || text(scope.project_id);
    if (!scope_id) throw new Error("a canonical project scope id is required");
    return { key_id: "", secret: "", scope_id };
  }
  const binding = requiredText(args.project_binding, "project_binding");
  const separator = binding.indexOf(".");
  if (separator <= 0 || separator === binding.length - 1) throw new Error("project_binding must contain a key and secret");
  const key_id = binding.slice(0, separator);
  const secret = binding.slice(separator + 1);
  if (key_id.length < 16 || secret.length < 16) throw new Error("project_binding is invalid");
  const scope = object(args.scope);
  const scope_id = text(args.project_scope_id) || text(args.scope_id) || text(scope.id) || text(scope.project_id);
  if (!scope_id) throw new Error("a canonical project scope id is required");
  return { key_id, secret, scope_id };
}

function bindingScope(args: JsonObject, binding: ProjectBinding): ScopeEnvelope {
  const scope = object(args.scope);
  const id = text(scope.id) || binding.scope_id;
  return normalizeScope({ visibility: "project", project_ids: [id.startsWith("project:") ? id : `project:${id}`] });
}
function projectRoot(args: JsonObject): string { return requiredText(args.project_root, "project_root"); }
function projectStore(paths: CraftPaths, args: JsonObject, binding: ProjectBinding): FileGovernanceStore { void projectRoot(args); return new FileGovernanceStore({ filePath: projectGovernancePath(paths, projectRoot(args)) }); }
function globalStore(paths: CraftPaths): FileGovernanceStore { return new FileGovernanceStore({ filePath: globalGovernancePath(paths) }); }
function assetKind(value: unknown): AssetKind {
  const kind = text(value);
  if (["decision", "fact", "rule", "preference", "procedure", "acceptance", "diagnostic", "script_artifact", "note"].includes(kind)) return kind as AssetKind;
  if (kind === "memory") return "preference";
  if (kind === "experience") return "procedure";
  if (kind === "notes") return "note";
  if (kind === "") return "note";
  return "fact";
}

function explicitAssetRef(args: JsonObject, valueDigest: string): AssetRef {
  const ref = object(args.asset_ref);
  if (text(ref.id) && text(ref.digest) && Number.isSafeInteger(Number(ref.version)) && Number(ref.version) > 0) {
    return { kind: (text(ref.kind) || "artifact") as AssetRef["kind"], id: text(ref.id), version: Number(ref.version), digest: text(ref.digest) };
  }
  throw new Error("asset_ref must refer to an existing owner asset (id, version and digest are required)");
}
function createHashSha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function placeholderAssetRef(valueDigest: string): AssetRef {
  return { kind: "artifact", id: `artifact:${valueDigest.replace(/^sha256:/u, "").slice(0, 32)}`, version: 1, digest: valueDigest };
}

function lookupInternal(paths: CraftPaths, args: JsonObject, scope: ScopeEnvelope): SelfEvolutionReceipt {
  const scenarioKey = text(args.scenario_key);
  const project = search(new FileGovernanceStore({ filePath: projectGovernancePath(paths, projectRoot(args)) }), { scope_envelope: scope, scenario_key: scenarioKey, include_global: false, limit: Number(args.limit ?? 20) });
  if (args.include_global !== true) return project;
  const globalReceipt = search(globalStore(paths), { scope_envelope: scope, scenario_key: scenarioKey, include_global: true, limit: Number(args.limit ?? 20) });
  const seen = new Set(project.entries.map(entry => entry.digest));
  const entries = [...project.entries, ...globalReceipt.entries.filter(entry => !seen.has(entry.digest))];
  return { ...project, entries: entries.slice(0, Math.max(0, Math.min(100, Number(args.limit ?? 20)))) };
}

export function selfEvolutionRecord(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const scope = bindingScope(args, binding);
  const store = projectStore(paths, args, binding);
  const trace: TaskTrace | null = args.task_trace === undefined ? null : normalizeTaskTrace(args.task_trace);
  const contentDigest = text(args.content_digest ?? args.digest) || (trace ? `sha256:${traceDigest(trace)}` : "");
  if (!contentDigest) throw new Error("content_digest or task_trace is required");
  const kind = args.asset_kind === undefined ? (trace ? deriveAssetKind(trace) : "note") : assetKind(args.asset_kind);
  let scenarioKey = text(args.scenario_key ?? args.scenario);
  let matchStatus = "unclassified";
  if (!scenarioKey && trace) {
    const matched = matchScenario(store, trace, scope);
    matchStatus = matched.status;
    scenarioKey = matched.status === "matched" ? matched.scenario.key : deriveScenario(trace);
  }
  if (!scenarioKey) scenarioKey = "general";
  if (!text(args.scenario_key) && !trace) throw new Error("scenario_key is required without task_trace");
  const refs = sourceRefs(args.source_refs);
  if (trace) refs.push({ kind: "task_trace", id: trace.task_id, digest: contentDigest, scenario_status: matchStatus });
  const record = accumulateCandidate(store, { asset_kind: kind, asset_ref: args.asset_ref === undefined ? (args.require_existing_asset_ref === true ? explicitAssetRef(args, contentDigest) : placeholderAssetRef(contentDigest)) : explicitAssetRef(args, contentDigest), content_digest: contentDigest, scenario_key: scenarioKey, scope_envelope: scope, source_refs: refs, evidence_refs: strings(args.evidence_refs), subject_refs: strings(args.subject_refs), world_entity_refs: strings(args.world_entity_refs), world_relation_refs: strings(args.world_relation_refs), now: text(args.now) || undefined });
  return { record: json(record), ...(trace ? { task_trace_digest: traceDigest(trace) } : {}), scenario_key: scenarioKey, content_stored: false };
}

function deriveScenario(trace: TaskTrace): string {
  const features = traceFeatures(trace);
  if (trace.verifier.kind === "page_assertion") return "acceptance";
  if (trace.source_kind === "failure" || trace.verifier.outcome === "failed") return "diagnostic";
  if (features.tool_family.some(name => name.startsWith("browser"))) return "browser_operation";
  return "general";
}

export function selfEvolutionPromoteProject(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const result = promoteProject(projectStore(paths, args, binding), { candidate_id: requiredText(args.candidate_id ?? args.id, "candidate_id"), verdict: args.verdict, now: text(args.now) || undefined, ...(args.trusted_verifiers === undefined ? {} : { trustedVerifiers: strings(args.trusted_verifiers) }) });
  return { id: result.record.id, record: json(result.record), status: result.record.status, validation: json(result.validation), idempotent: result.idempotent, content_stored: false };
}

function approvalRefFromArgs(args: JsonObject): string {
  return text(args.approval_ref) || text(object(args.approval_signature).approval_signature);
}

export function selfEvolutionPromoteGlobal(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  const store = globalStore(paths);
  const action = text(args.action) || "qualify";
  const approvalSignature = object(args.approval_signature);
  if (action === "qualify") {
    const result = qualifyGlobalCandidate(store, { content_digest: text(args.content_digest), matched_pairs: Number(args.matched_pairs), held_out: (args.held_out ?? args.verdict) as EvaluationVerdict, approval_ref: approvalRefFromArgs(args), approval_signature: Object.keys(approvalSignature).length ? approvalSignature as never : undefined, now: text(args.now) || undefined });
    return { id: result.record.id, record: json(result.record), status: result.record.status, idempotent: result.idempotent, content_stored: false };
  }
  if (action === "canary") {
    const record = startGlobalCanary(store, { candidate_id: requiredText(args.candidate_id ?? args.id, "candidate_id"), canary_project_ids: strings(args.canary_project_ids), approval_ref: approvalRefFromArgs(args), approval_signature: Object.keys(approvalSignature).length ? approvalSignature as never : undefined, now: text(args.now) || undefined });
    return { id: record.id, record: json(record), status: record.status, content_stored: false };
  }
  if (action === "current") {
    const record = promoteGlobalCurrent(store, { candidate_id: requiredText(args.candidate_id ?? args.id, "candidate_id"), matched_pairs: Number(args.matched_pairs), canary_passed: args.canary_passed === true, approval_ref: approvalRefFromArgs(args), approval_signature: Object.keys(approvalSignature).length ? approvalSignature as never : undefined, now: text(args.now) || undefined });
    return { id: record.id, record: json(record), status: record.status, content_stored: false };
  }
  if (action === "feedback") {
    const record = feedbackGlobal(store, { candidate_id: requiredText(args.candidate_id ?? args.id, "candidate_id"), status: args.status === "revoked" ? "revoked" : "degraded", receipt_id: requiredText(args.receipt_id, "receipt_id"), session_id: requiredText(args.session_id, "session_id"), task_id: requiredText(args.task_id, "task_id"), turn_id: requiredText(args.turn_id, "turn_id"), evidence_ref: requiredText(args.evidence_ref, "evidence_ref"), reason: text(args.reason), now: text(args.now) || undefined });
    return { id: record.id, record: json(record), status: record.status, content_stored: false };
  }
  if (action === "rollback" || action === "restore") {
    const current = getRecord(store, requiredText(args.candidate_id ?? args.id, "candidate_id"));
    if (!current) throw new Error("global record not found");
    if (action === "rollback") return { rollback: json(resolveGlobalRollback(store, current)) };
    return json(restoreGlobalRollback(store, current));
  }
  throw new Error(`unsupported global action: ${action}`);
}

export function selfEvolutionLookup(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  return lookupInternal(paths, args, bindingScope(args, binding)) as unknown as JsonObject;
}

export function selfEvolutionLookupForContext(paths: CraftPaths, args: JsonObject): SelfEvolutionReceipt {
  const filePath = projectGovernancePath(paths, projectRoot(args));
  const scope = normalizeScope({ visibility: "project", project_ids: [text(object(args.scope).id) || projectRoot(args)] });
  const scenarioKey = text(args.scenario_key) || "general";
  let mtimeMs: number | undefined;
  try { mtimeMs = statSync(filePath).mtimeMs; } catch { return lookupInternal(paths, { ...args, scenario_key: scenarioKey }, scope); }
  const key = JSON.stringify({ filePath, mtimeMs, scenarioKey, include_global: args.include_global === true, limit: Number(args.limit ?? 20) });
  const cached = CONTEXT_CACHE.get(key);
  if (cached) return cached.value;
  const value = lookupInternal(paths, { ...args, scenario_key: scenarioKey }, scope);
  if (CONTEXT_CACHE.size >= CONTEXT_CACHE_LIMIT) {
    const oldest = CONTEXT_CACHE.keys().next().value;
    if (oldest !== undefined) CONTEXT_CACHE.delete(oldest);
  }
  CONTEXT_CACHE.set(key, { mtimeMs, value });
  return value;
}

export function clearSelfEvolutionContextCache(): void { CONTEXT_CACHE.clear(); }

export function selfEvolutionFeedback(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  if (text(args.target_scope) === "global") return selfEvolutionPromoteGlobal(paths, { ...args, action: "feedback" });
  const store = projectStore(paths, args, binding);
  const id = text(args.candidate_id ?? args.id);
  const record = id ? getRecord(store, id) : null;
  if (!record) throw new Error("content entry not found");
  const result = feedback(store, { candidate_id: record.id, asset_ref: record.asset_ref, receipt_id: requiredText(args.receipt_id, "receipt_id"), session_id: requiredText(args.session_id, "session_id"), task_id: requiredText(args.task_id, "task_id"), turn_id: requiredText(args.turn_id, "turn_id"), evidence_ref: requiredText(args.evidence_ref, "evidence_ref"), status: args.status as never, reason: text(args.reason), scope_envelope: bindingScope(args, binding), now: text(args.now) || undefined });
  return { id: result.id, record: json(result), status: result.status, content_stored: false };
}

export function selfEvolutionStatus(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  const project = listSelfEvolutionRecords(projectStore(paths, args, { key_id: "", secret: "", scope_id: "" }));
  const global = listSelfEvolutionRecords(globalStore(paths));
  return { project_total: project.length, global_total: global.length, project_reusable: project.filter(row => PROJECT_REUSABLE.has(row.status)).length, global_reusable: global.filter(row => GLOBAL_REUSABLE.has(row.status)).length, content_stored: false };
}

export function selfEvolutionDreaming(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const project = listSelfEvolutionRecords(projectStore(paths, args, binding));
  const global = args.include_global === true ? listSelfEvolutionRecords(globalStore(paths)) : [];
  return buildDreamingReport({
    records: [...project, ...global],
    scope: bindingScope(args, binding),
    stale_after_days: args.stale_after_days === undefined ? undefined : Number(args.stale_after_days),
  }) as unknown as JsonObject;
}

export function selfEvolutionAcceptanceReport(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const records = listSelfEvolutionRecords(projectStore(paths, args, binding));
  const requiredHosts = strings(args.required_hosts).filter((host): host is "codex" | "claude" => host === "codex" || host === "claude");
  return json(buildPairedAcceptanceReport({
    manifests: array(args.manifests) as never,
    records,
    rejected_candidates: Number(args.rejected_candidates ?? 0),
    revoked_assets: Number(args.revoked_assets ?? 0),
    ...(requiredHosts.length ? { required_hosts: requiredHosts } : {}),
  }));
}

export function selfEvolutionMetaEvolve(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  return json(evaluateMetaEvolutionProposal(object(args.proposal) as never));
}

export function selfEvolutionWorldModel(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const store = projectStore(paths, args, binding);
  const scope = bindingScope(args, binding);
  const action = text(args.action) || "list";
  if (action === "register") return json(registerWorldEntity(store, { ...(text(args.id) ? { id: text(args.id) } : {}), kind: requiredText(args.kind, "kind") as never, name: requiredText(args.name, "name"), scope_envelope: scope, ...(args.identity === undefined ? {} : { identity: object(args.identity) }), aliases: strings(args.aliases), ...(args.attributes === undefined ? {} : { attributes: object(args.attributes) }), status: args.status === "candidate" ? "candidate" : "observed" }));
  if (action === "get") { const entity = getWorldEntity(store, requiredText(args.id, "id")); if (!entity) throw new Error("world entity not found"); return json(entity); }
  if (action === "resolve") return json(resolveWorldEntity(store, requiredText(args.query, "query"), scope));
  if (action === "list") return { entities: json(listWorldEntities(store, scope, args.kind as never, args.status as never)) };
  if (action === "confirm") return json(confirmWorldEntity(store, requiredText(args.id, "id"), strings(args.evidence_refs), args.activate === true));
  if (action === "activate") return json(activateWorldEntity(store, requiredText(args.id, "id"), strings(args.evidence_refs)));
  if (action === "revoke") return json(revokeWorldEntity(store, requiredText(args.id, "id"), strings(args.evidence_refs), text(args.reason) || "revoked"));
  if (action === "rollback") return json(rollbackWorldEntity(store, requiredText(args.id, "id"), Number(args.target_version), strings(args.evidence_refs)));
  if (action === "link") return json(linkWorldEntities(store, { from: requiredText(args.from, "from"), to: requiredText(args.to, "to"), kind: args.kind as never, scope_envelope: scope, evidence_refs: strings(args.evidence_refs) }));
  if (action === "revoke_relation") return json(revokeWorldRelation(store, requiredText(args.id, "id"), strings(args.evidence_refs), text(args.reason) || "revoked"));
  if (action === "restore_relation") return json(restoreWorldRelation(store, requiredText(args.id, "id"), strings(args.evidence_refs)));
  if (action === "merge") return json(mergeWorldEntities(store, requiredText(args.from, "from"), requiredText(args.to, "to"), strings(args.evidence_refs)));
  throw new Error(`unsupported World action: ${action}`);
}

export function selfEvolutionScenario(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const store = args.target_scope === "global" ? globalStore(paths) : projectStore(paths, args, binding);
  const scope = args.target_scope === "global" ? normalizeScope({ visibility: "global" }) : bindingScope(args, binding);
  const action = text(args.action) || "list";
  if (action === "seed") { ensureBuiltinScenarios(store, scope); return { scenarios: json(listScenarios(store, scope)) }; }
  if (action === "register") return json(registerScenario(store, { key: requiredText(args.key, "key"), domain_hint: args.domain_hint as AssetDomain, selectors: object(args.selectors), applies_when: requiredText(args.applies_when, "applies_when"), excludes: requiredText(args.excludes, "excludes"), reuse_form: args.reuse_form as never, verification: args.verification as never, scope_envelope: scope, version: args.version === undefined ? undefined : Number(args.version), status: args.status as never, parent_key: text(args.parent_key) || undefined }));
  if (action === "activate") return json(activateScenario(store, requiredText(args.key, "key"), scope));
  if (action === "retire") return json(retireScenario(store, requiredText(args.key, "key"), scope));
  if (action === "get") return json(listScenarios(store, scope).find(item => item.key === requiredText(args.key, "key")) ?? null);
  if (action === "list") return { scenarios: json(listScenarios(store, scope)) };
  if (action === "match") return json(matchScenario(store, normalizeTaskTrace(args.task_trace), scope));
  throw new Error(`unsupported scenario action: ${action}`);
}

export function selfEvolutionNotes(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const store = projectStore(paths, args, binding);
  const scope = bindingScope(args, binding);
  const action = text(args.action) || "list";
  if (action === "create") {
    const subjectType = args.subject_type as NoteSubjectType;
    const subjectRef = requiredText(args.subject_ref, "subject_ref");
    const sources = sourceRefs(args.source_refs);
    const noteText = requiredText(args.text, "text");
    if (["system", "cluster", "cluster_node", "service_instance", "endpoint"].includes(subjectType)) {
      const entity = getWorldEntity(store, subjectRef);
      if (!entity || entity.kind !== subjectType || !scopesCompatible(entity.scope_envelope, scope)
        || ["revoked", "stale", "merged"].includes(entity.status)) throw new Error("World Note subject is unavailable");
      if (!sources.length || sources.length > 4 || args.status === "confirmed") throw new Error("World Note requires a bounded source list and starts observed");
      validateContentBody(noteText);
    }
    return json(createNote(store, { subject_type: subjectType, subject_ref: subjectRef, scope_envelope: scope,
      text: noteText, source_refs: sources, status: args.status as never }));
  }
  if (action === "confirm") return json(confirmNote(store, requiredText(args.id, "id"), args.expected_version === undefined ? undefined : Number(args.expected_version)));
  if (action === "revoke") return json(revokeNote(store, requiredText(args.id, "id"), args.expected_version === undefined ? undefined : Number(args.expected_version), text(args.reason) || "revoked"));
  if (action === "list") return { notes: json(listNotes(store, scope, args.subject_type as NoteSubjectType | undefined, args.status as never)) };
  throw new Error(`unsupported note action: ${action}`);
}

export function selfEvolutionActivation(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  const store = globalStore(paths);
  const action = text(args.action) || "get";
  if (action === "get") return json(currentActivation(store) ?? {});
  if (action === "activate") return json(activateGlobal(store, object(args.record) as unknown as GovernanceRecord, requiredText(args.approval_ref, "approval_ref")));
  if (action === "policy") return json(saveProjectGlobalPolicy(store, { project_id: text(args.project_id), allow_global: args.allow_global === true, allowed_domains: strings(args.allowed_domains), canary_only: args.canary_only === true }));
  if (action === "get_policy") return json(projectGlobalPolicy(store, text(args.project_id)));
  if (action === "rollback") return json(rollbackActivation(store, object(args.target) as never));
  throw new Error(`unsupported activation action: ${action}`);
}

export function selfEvolutionUse(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  const store = projectStore(paths, args, { key_id: "", secret: "", scope_id: "" });
  if (text(args.action) === "record") {
    return json(recordUse(store, { record_id: text(args.record_id), receipt_id: text(args.receipt_id), session_id: text(args.session_id), task_id: text(args.task_id), stage: text(args.stage) as UseStage, outcome: (text(args.outcome) || "unknown") as UseOutcome, evidence_ref: text(args.evidence_ref) || undefined, at: text(args.at) || new Date().toISOString() }));
  }
  return { confirmed: hasSuccessfulUse(store, text(args.record_id)), record_id: text(args.record_id) };
}

export function serializeReceipt(receipt: SelfEvolutionReceipt): SelfEvolutionReceipt { return { scope: receipt.scope, scenario_key: receipt.scenario_key, entries: receipt.entries }; }

export function selfEvolutionLegacyAccumulate(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  const statement = requiredText(args.statement, "statement");
  const contentDigest = `sha256:${createHashSha(statement)}`;
  return selfEvolutionRecord(paths, { ...args, asset_kind: assetKind(args.asset_kind ?? args.domain), content_digest: contentDigest, scenario_key: text(args.scenario_key) || "general" }).record as JsonObject;
}
export function selfEvolutionLegacyPromote(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  return selfEvolutionPromoteProject(paths, { ...args, candidate_id: text(args.candidate_id ?? args.id) });
}
export function selfEvolutionLegacySearch(paths: CraftPaths, args: JsonObject): JsonObject {
  const binding = assertProjectBinding(args);
  const receipt = lookupInternal(paths, { ...args, include_global: args.include_global === true }, bindingScope(args, binding));
  return { entries: receipt.entries, receipt };
}
export function selfEvolutionLegacyFeedback(paths: CraftPaths, args: JsonObject): JsonObject {
  assertProjectBinding(args);
  return selfEvolutionFeedback(paths, { ...args, candidate_id: text(args.candidate_id ?? args.id) });
}

export function createSelfEvolutionToolHandlers(paths: CraftPaths): Record<string, ToolHandler> {
  const stores = {
    self_evolution_record: (args: JsonObject) => selfEvolutionRecord(paths, args),
    self_evolution_promote_project: (args: JsonObject) => selfEvolutionPromoteProject(paths, args),
    self_evolution_promote_global: (args: JsonObject) => selfEvolutionPromoteGlobal(paths, args),
    self_evolution_lookup: (args: JsonObject) => selfEvolutionLookup(paths, args),
    self_evolution_status: (args: JsonObject) => selfEvolutionStatus(paths, args),
    self_evolution_dreaming: (args: JsonObject) => selfEvolutionDreaming(paths, args),
    self_evolution_acceptance_report: (args: JsonObject) => selfEvolutionAcceptanceReport(paths, args),
    self_evolution_meta_evolve: (args: JsonObject) => selfEvolutionMetaEvolve(paths, args),
    self_evolution_feedback_bound: (args: JsonObject) => selfEvolutionFeedback(paths, args),
    self_evolution_world_model: (args: JsonObject) => selfEvolutionWorldModel(paths, args),
    self_evolution_scenario: (args: JsonObject) => selfEvolutionScenario(paths, args),
    self_evolution_notes: (args: JsonObject) => selfEvolutionNotes(paths, args),
    self_evolution_activation: (args: JsonObject) => selfEvolutionActivation(paths, args),
    self_evolution_use: (args: JsonObject) => selfEvolutionUse(paths, args),
  };
  return Object.fromEntries(Object.entries(stores).map(([name, handler]) => [`craft_${name}`, handler]));
}
