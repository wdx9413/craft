import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { CraftService } from "../craft-service.ts";
import type { JsonObject } from "../../infrastructure/store.ts";
import { payload, stableDigest } from "../../digest.ts";
import { completeExperienceScenarioClassificationRequest, createExperienceScenarioClassificationRequest, experienceScenarioCanClassify, experienceScenarioIsRetired, getExperienceScenarioClassificationRequest, listExperienceScenarios, proposeExperienceScenarioMigration, recordExperienceScenario, retireExperienceScenario, validateExperienceScenarioDefinition } from '@craft/capability-experience/scenario-catalog';
import { projectExperienceDirectory, projectPathAliasDigest } from "../../project-experience-directory.ts";
import { assertContextReadCurrent } from "../../context-access-guard.ts";
import { codexTaskGoalDigest } from "../../codex-task-prose.ts";
import { isCompletePassingControlledReport, normalizeLearningEvaluationBinding } from "../../learning-cycle-evaluation-binding.ts";
import { contextVerifiedEvidenceId } from 'craft-common-base/context-feedback';

declare module "../craft-service.ts" {
  interface CraftService { learningCycleFinalize(args: JsonObject): JsonObject; learningCycleFinalizeEvaluation(args: JsonObject): Promise<JsonObject>; learningCycleRequestGet(args: JsonObject): JsonObject; learningCycleTaskEvidenceList(args: JsonObject): JsonObject; experienceScenarioList(args: JsonObject): JsonObject; experienceScenarioRetire(args: JsonObject): JsonObject; experienceScenarioMigrationPropose(args: JsonObject): JsonObject; experienceScenarioClassificationRequestGet(args: JsonObject): JsonObject; experienceScenarioClassificationRequestComplete(args: JsonObject): JsonObject; craftNotesObserveDirectory(args: JsonObject): JsonObject; }
}

const SECRET = /(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*[^\s]{8,}/iu;

function classificationContext(value: unknown): JsonObject | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("scenario_context must be a bounded object");
  const context = value as JsonObject;
  const field = (name: string): string => {
    const raw = context[name];
    if (typeof raw !== "string" || !raw.trim() || raw.trim().length > 320 || /[\r\n\0]/u.test(raw) || SECRET.test(raw)) {
      throw new Error(`scenario_context.${name} must be a short sanitized summary`);
    }
    return raw.trim();
  };
  if (context.sanitized !== true || context.content_stored !== false) throw new Error("scenario_context must attest sanitized content-free input");
  return { task_goal: field("task_goal"), effect_summary: field("effect_summary"), sanitized: true, content_stored: false };
}

/** MCP/Skill Host completion entry point. Host attestation creates an Observation, never a release. */
export function installLearningCycleMethods(serviceClass: typeof CraftService): void {
  serviceClass.prototype.experienceScenarioList = function (args) {
    const scope = typeof args.scope === "string" ? args.scope.trim()
      : typeof args.scope_kind === "string" && typeof args.scope_id === "string" ? `${args.scope_kind}:${args.scope_id.trim()}` : "";
    const match = /^project:([A-Za-z0-9_-]{1,96})$/u.exec(scope);
    if (!match) throw new Error("Experience scenario catalog requires one explicit project scope");
    const experienceDir = projectExperienceDirectory(this.store, scope, typeof args.project_root === "string" ? args.project_root : undefined);
    return { scope, ...listExperienceScenarios(experienceDir, match[1]!) };
  };
  serviceClass.prototype.experienceScenarioClassificationRequestGet = function (args) {
    const scope = typeof args.scope === "string" ? args.scope.trim() : "";
    const match = /^project:([A-Za-z0-9_-]{1,96})$/u.exec(scope);
    if (!match || typeof args.request_id !== "string" || !args.request_id.trim()) throw new Error("Experience classification request requires an explicit project scope and id");
    const reference = this.store.get("experience_scenario_classification_request_ref", args.request_id);
    if (reference.scope !== scope) throw new Error("Experience classification request reference scope does not match");
    const aliasDigest = typeof reference.project_path_alias_digest === "string" ? reference.project_path_alias_digest : undefined;
    if (aliasDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(aliasDigest)) throw new Error("Experience classification request project alias digest is invalid");
    const experienceDir = projectExperienceDirectory(this.store, scope, typeof args.project_root === "string" ? args.project_root : undefined,
      false, aliasDigest);
    const request = getExperienceScenarioClassificationRequest(experienceDir, args.request_id);
    if (request.scope !== scope) throw new Error("Experience classification request scope does not match");
    return { request, taxonomy: listExperienceScenarios(experienceDir, match[1]!), content_stored: false };
  };
  serviceClass.prototype.experienceScenarioClassificationRequestComplete = function (args) {
    const scope = typeof args.scope === "string" ? args.scope.trim() : "";
    const match = /^project:([A-Za-z0-9_-]{1,96})$/u.exec(scope);
    if (!match || typeof args.request_id !== "string" || !args.request_id.trim()) throw new Error("Experience classification completion requires an explicit project scope and id");
    if (args.status !== "classified" && args.status !== "unclassified") throw new Error("Experience classification status is invalid");
    const ref = this.store.get("experience_scenario_classification_request_ref", args.request_id);
    if (ref.scope !== scope) throw new Error("Experience classification request reference scope does not match");
    const aliasDigest = typeof ref.project_path_alias_digest === "string" ? ref.project_path_alias_digest : undefined;
    if (aliasDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(aliasDigest)) throw new Error("Experience classification request project alias digest is invalid");
    const experienceDir = projectExperienceDirectory(this.store, scope, typeof args.project_root === "string" ? args.project_root : undefined,
      false, aliasDigest);
    const current = getExperienceScenarioClassificationRequest(experienceDir, args.request_id);
    if (current.scope !== scope) throw new Error("Experience classification request scope does not match");
    const completed = completeExperienceScenarioClassificationRequest({ experience_dir: experienceDir, request_id: args.request_id,
      expected_version: Number(args.expected_version), status: args.status, result_digest: String(args.result_digest ?? "") });
    if (ref.status === "awaiting_model") this.store.save("experience_scenario_classification_request_ref", args.request_id,
      { ...payload(ref), status: args.status, result_digest: args.result_digest, request_version: Number((completed.request as JsonObject).version) });
    else if (ref.status !== args.status || ref.result_digest !== args.result_digest) throw new Error("Experience classification request reference conflicts with its prior result");
    return completed;
  };
  serviceClass.prototype.experienceScenarioRetire = function (args) {
    const scope = typeof args.scope === "string" ? args.scope.trim()
      : typeof args.scope_kind === "string" && typeof args.scope_id === "string" ? `${args.scope_kind}:${args.scope_id.trim()}` : "";
    const match = /^project:([A-Za-z0-9_-]{1,96})$/u.exec(scope);
    if (!match) throw new Error("Experience scenario retirement requires an explicit project scope");
    if (!Number.isSafeInteger(args.expected_catalog_version) || Number(args.expected_catalog_version) < 0) throw new Error("expected_catalog_version must be a non-negative integer");
    if (typeof args.request_id !== "string" || !args.request_id.trim() || typeof args.reason !== "string" || !args.reason.trim()) throw new Error("request_id and reason must not be empty");
    const scenarioKey = String(args.scenario_key ?? "");
    if (!/^[a-z0-9][a-z0-9._/-]{0,95}$/u.test(scenarioKey)) throw new Error("Experience scenario retirement request is invalid");
    const experienceDir = projectExperienceDirectory(this.store, scope, typeof args.project_root === "string" ? args.project_root : undefined, true);
    const result = retireExperienceScenario({ experience_dir: experienceDir, project_id: match[1]!, scenario_key: scenarioKey,
      expected_catalog_version: Number(args.expected_catalog_version), request_id: args.request_id, reason: args.reason });
    const transition = result.transition as JsonObject;
    const retirementDigest = String(transition.reason_digest);
    let revokedProcedureCount = 0, cancelledDispatchCount = 0;
    this.store.transaction(() => {
      const procedures = this.store.list("experience_procedure", 10_000, procedure => {
        const signature = procedure.scenario_signature as JsonObject | undefined;
        return procedure.scope === `project:${match[1]}` && signature?.scenario_key === scenarioKey;
      });
      const ids = new Set(procedures.map(procedure => String(procedure.id)));
      for (const procedure of procedures) {
        if (procedure.lifecycle !== "rolled_back" || procedure.scenario_retirement_digest !== retirementDigest) {
          this.store.save("experience_procedure", String(procedure.id), { ...payload(procedure), lifecycle: "rolled_back", routeable: false,
            scenario_retired: true, scenario_retirement_digest: retirementDigest });
          revokedProcedureCount += 1;
        }
        const release = this.store.find("experience_release", String(procedure.id));
        if (release && release.status !== "revoked") this.store.save("experience_release", String(release.id), { ...payload(release), status: "revoked",
          revocation_reason_digest: retirementDigest });
      }
      for (const dispatch of this.store.list("experience_evaluation_dispatch", 10_000,
        item => ids.has(String(item.procedure_id)) && item.status === "awaiting_adapter")) {
        this.store.save("experience_evaluation_dispatch", String(dispatch.id), { ...payload(dispatch), status: "cancelled",
          cancellation_reason_digest: retirementDigest });
        cancelledDispatchCount += 1;
      }
    });
    return { ...result, revoked_procedure_count: revokedProcedureCount, cancelled_dispatch_count: cancelledDispatchCount };
  };
  serviceClass.prototype.experienceScenarioMigrationPropose = function (args) {
    const scope = typeof args.scope === "string" ? args.scope.trim()
      : typeof args.scope_kind === "string" && typeof args.scope_id === "string" ? `${args.scope_kind}:${args.scope_id.trim()}` : "";
    const match = /^project:([A-Za-z0-9_-]{1,96})$/u.exec(scope);
    if (!match) throw new Error("Experience scenario migration requires an explicit project scope");
    if (!Array.isArray(args.source_keys) || !Array.isArray(args.targets)) throw new Error("Experience scenario migration sources and targets must be arrays");
    const mode = String(args.mode);
    const sourceKeys = [...new Set(args.source_keys as string[])], targets = args.targets as Array<{ scenario_key?: string }>;
    if ((mode !== "merge" && mode !== "split") || !Number.isSafeInteger(args.expected_catalog_version) || Number(args.expected_catalog_version) < 0
      || typeof args.request_id !== "string" || !args.request_id.trim() || typeof args.reason !== "string" || !args.reason.trim()
      || sourceKeys.length !== (args.source_keys as unknown[]).length
      || mode === "merge" && (sourceKeys.length < 2 || targets.length !== 1)
      || mode === "split" && (sourceKeys.length !== 1 || targets.length < 2 || targets.length > 8)) {
      throw new Error("Experience scenario migration proposal is invalid");
    }
    const experienceDir = projectExperienceDirectory(this.store, scope, typeof args.project_root === "string" ? args.project_root : undefined, true);
    return proposeExperienceScenarioMigration({ experience_dir: experienceDir, project_id: match[1]!,
      mode: String(args.mode) as "merge" | "split", source_keys: args.source_keys as string[],
      targets: args.targets as Array<{ scenario_key: string; definition: unknown }>,
      expected_catalog_version: Number(args.expected_catalog_version), request_id: args.request_id, reason: args.reason });
  };
  serviceClass.prototype.learningCycleRequestGet = function (args) {
    const id = args.request_id;
    if (typeof id !== "string" || !id.trim()) throw new Error("request_id must not be empty");
    const request = this.store.get("workflow_evolution_request", id.trim());
    const refs = Array.isArray(request.observation_refs) ? request.observation_refs as JsonObject[] : [];
    const observations = refs.map(ref => {
      const observation = this.store.get("workflow_evolution_observation", String(ref.id), Number(ref.version));
      const evaluationLinks = this.store.list("experience_learning_evaluation_link", 17,
        item => item.observation_id === observation.id && item.status === "passed");
      const controlledEvaluations = evaluationLinks.slice(0, 16).map(item => ({ evaluation_id: item.evaluation_id, evidence_id: item.evidence_id, report_digest: item.report_digest,
          host_evidence_digest: item.host_evidence_digest, expected: item.expected, passed: item.passed }));
      const hasControlledEvaluations = controlledEvaluations.length > 0;
      return hasControlledEvaluations ? { ...observation, controlled_evaluations: controlledEvaluations,
        controlled_evaluations_truncated: evaluationLinks.length > controlledEvaluations.length } : observation;
    });
    return { request, observations, content_stored: false, execution_authority: false };
  };
  serviceClass.prototype.learningCycleTaskEvidenceList = function (args) {
    if (!Array.isArray(args.session_ids) || args.session_ids.length < 1 || args.session_ids.length > 100
      || args.session_ids.some(id => typeof id !== "string" || !id.trim() || id.trim().length > 256 || /[\r\n\0]/u.test(id))) {
      throw new Error("session_ids must contain 1 to 100 bounded Host session identifiers");
    }
    const sessionIds = new Set((args.session_ids as string[]).map(id => id.trim()));
    const limit = args.limit === undefined ? 1_000 : args.limit;
    if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 10_000) throw new Error("limit must be an integer between 1 and 10000");
    const linkedOutcomes = new Map<string, Array<{ session_id: string; task_id: string; host: string; outcome: string; observation_id: string }>>();
    const observations = this.store.list("workflow_evolution_observation", Number(limit) + 1, item => {
      const source = item.source as JsonObject | undefined;
      return item.sanitized === true && item.content_stored === false && Array.isArray(item.evidence_ids)
        && typeof source?.session_id === "string" && sessionIds.has(source.session_id);
    });
    for (const observation of observations.slice(0, Number(limit))) {
      const source = observation.source as JsonObject;
      if (typeof source.id !== "string" || typeof source.kind !== "string" || !["passed", "failed"].includes(String(observation.outcome))) continue;
      for (const evidenceId of observation.evidence_ids as string[]) {
        const linked = linkedOutcomes.get(evidenceId) ?? [];
        linked.push({ session_id: String(source.session_id), task_id: source.id, host: source.kind.startsWith("host:") ? source.kind.slice(5) : "", observation_id: String(observation.id),
          outcome: String(observation.outcome) });
        linkedOutcomes.set(evidenceId, linked);
      }
    }
    const evidenceRecords = this.store.list("evidence", Number(limit) + 1, item => {
      const metadata = item.metadata as JsonObject | undefined;
      return item.record_origin !== "caller_asserted" && item.source_type === "host_completion_signal"
        && metadata?.provenance === "host_completion_signal" && metadata.content_stored === false
        && typeof metadata.source_session_id === "string" && sessionIds.has(metadata.source_session_id);
    });
    let excludedUnusableReceiptCount = 0;
    const evidence = evidenceRecords.slice(0, Number(limit)).flatMap(item => {
      const metadata = item.metadata as JsonObject;
      if (typeof metadata.host !== "string" || !metadata.host.trim() || metadata.host.length > 64 || typeof metadata.turn_id !== "string" || !metadata.turn_id.trim()
        || typeof metadata.task_id !== "string" || !metadata.task_id.trim()
        || typeof metadata.context_receipt_id !== "string" || typeof metadata.verification_ref_digest !== "string"
        || typeof metadata.terminal_identity_digest !== "string" || metadata.verification_outcome !== undefined
          && metadata.verification_outcome !== "passed" && metadata.verification_outcome !== "failed"
        || metadata.task_goal_digest !== undefined && (typeof metadata.task_goal_digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(metadata.task_goal_digest))
        || metadata.project_scope_id !== undefined && (typeof metadata.project_scope_id !== "string" || !/^project:[A-Za-z0-9_-]{1,96}$/u.test(metadata.project_scope_id))) return [];
      const linked = (linkedOutcomes.get(String(item.id)) ?? []).filter(observation => observation.session_id === metadata.source_session_id
        && observation.task_id === metadata.task_id && observation.host === metadata.host);
      const linkedResults = new Set(linked.map(observation => observation.outcome));
      if (linkedResults.size === 0) return [];
      const verificationOutcome = [...linkedResults][0]!;
      const receipt = this.store.find("context_resolution_receipt", String(metadata.context_receipt_id));
      const receiptScope = receipt?.scope as JsonObject | undefined;
      const receiptProject = receiptScope?.kind === "project" && typeof receiptScope.id === "string"
        ? receiptScope.id.startsWith("project:") ? receiptScope.id : `project:${receiptScope.id}` : null;
      if (!receipt || !receiptProject) { excludedUnusableReceiptCount++; return []; }
      const conflicting = linkedResults.size > 1 || linkedResults.size === 1 && metadata.verification_outcome !== undefined
        && metadata.verification_outcome !== verificationOutcome || typeof metadata.project_scope_id === "string" && receiptProject !== null
        && metadata.project_scope_id !== receiptProject;
      return [{ evidence_id: item.id, host: metadata.host, session_id: metadata.source_session_id, turn_id: metadata.turn_id,
        task_id: metadata.task_id, context_receipt_id: metadata.context_receipt_id,
        verification_ref_digest: metadata.verification_ref_digest, terminal_identity_digest: metadata.terminal_identity_digest,
        ...(typeof metadata.task_goal_digest === "string" ? { task_goal_digest: metadata.task_goal_digest } : {}),
        project_scope_id: typeof metadata.project_scope_id === "string" ? metadata.project_scope_id : receiptProject,
        verification_outcome: conflicting ? "conflict" : verificationOutcome, verified: !conflicting,
        ...(conflicting ? { evidence_conflict: true, conflicting_observation_ids: [...new Set(linked.map(observation => observation.observation_id))].sort() } : {}), content_stored: false }];
    });
    return { evidence, evidence_count: evidence.length, excluded_unusable_receipt_count: excludedUnusableReceiptCount, partial: observations.length > Number(limit) || evidenceRecords.length > Number(limit), content_stored: false };
  };
  serviceClass.prototype.learningCycleFinalize = function (args) {
    const experienceOwner = this.ownerServices.get("experience");
    if (this.storageOwner === "context" && !experienceOwner) throw new Error("Experience owner is unavailable");
    if (this.storageOwner !== "experience" && experienceOwner) return experienceOwner.learningCycleFinalize(args);
    const requiredText = (key: string): string => {
      const value = args[key];
      if (typeof value !== "string" || !value.trim()) throw new Error(`${key} must not be empty`);
      return value.trim();
    };
    const host = requiredText("host");
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(host)) throw new Error("host must be a bounded Host identifier");
    const taskId = requiredText("task_id"), turnId = requiredText("turn_id"), receiptId = requiredText("context_receipt_id");
    const sessionId = args.session_id === undefined ? null : requiredText("session_id");
    if (sessionId && (sessionId.length > 256 || /[\r\n\0]/u.test(sessionId))) throw new Error("session_id must be a bounded Host session identifier");
    const outcome = requiredText("verification_outcome");
    if (outcome !== "passed" && outcome !== "failed") throw new Error("verification_outcome must be passed or failed");
    const verificationRef = requiredText("verification_ref");
    const contextStore = this.contextResolution.ownerStores.get("context") ?? this.store;
    const resolution = contextStore.find("context_resolution_receipt", receiptId);
    const pack = resolution ? null : contextStore.find("context_pack_receipt", receiptId);
    const receipt = resolution ?? (pack ? contextStore.find("context_resolution_receipt", String(pack.context_receipt_id)) : null);
    if (!receipt) throw new Error("context_receipt_id must reference a stored Context receipt");
    assertContextReadCurrent(contextStore, receipt, this.contextResolution.ownerStores);
    if (args.verified !== true) return { status: "ignored", reason: "verification_not_attested", observation: null, request: null, idempotent: false };
    const scope = receipt.scope as JsonObject | undefined;
    if (!scope || typeof scope.kind !== "string" || typeof scope.id !== "string") throw new Error("Context receipt has no usable scope");
    if (receipt.task_id && receipt.task_id !== taskId) throw new Error("task_id does not match the Context receipt");
    const scenarioInput = args.scenario_key;
    if (scenarioInput !== undefined && (typeof scenarioInput !== "string" || !/^[a-z0-9][a-z0-9._/-]{0,95}$/u.test(scenarioInput))) throw new Error("scenario_key must be a bounded stable identifier");
    const projectScope = scope.kind === "project" ? String(scope.id).startsWith("project:") ? String(scope.id) : `project:${scope.id}` : null;
    const observationScope = projectScope ?? `${scope.kind}:${scope.id}`;
    const projectRoot = typeof args.project_root === "string" ? args.project_root : undefined;
    if (this.storageOwner === "experience" && projectRoot && projectScope) {
      const resolved = this.scopeIdentity.resolveProject({ project_root: projectRoot });
      if (((resolved.identity as JsonObject).canonical_scope as JsonObject).id !== projectScope) {
        throw new Error("Experience project root does not match the Context receipt scope");
      }
    }
    const coarseScenario = args.coarse_scenario_key;
    if (coarseScenario !== undefined && (typeof coarseScenario !== "string" || !/^[a-z0-9][a-z0-9._/-]{0,95}$/u.test(coarseScenario))) throw new Error("coarse_scenario_key must be a bounded stable identifier");
    if (coarseScenario !== undefined && scenarioInput === undefined) throw new Error("coarse_scenario_key requires scenario_key");
    const verifierDigest = args.scenario_verifier_digest;
    if (verifierDigest !== undefined && (typeof verifierDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(verifierDigest))) throw new Error("scenario_verifier_digest must be a SHA-256 digest");
    const scenarioDefinition = args.scenario_definition;
    const coarseScenarioDefinition = args.coarse_scenario_definition;
    const validatedScenarioDefinition = validateExperienceScenarioDefinition(scenarioDefinition);
    const validatedCoarseScenarioDefinition = validateExperienceScenarioDefinition(coarseScenarioDefinition);
    const scenarioContext = classificationContext(args.scenario_context);
    if (validatedCoarseScenarioDefinition && coarseScenario === undefined) throw new Error("coarse scenario definition requires coarse_scenario_key");
    const experienceDir = projectScope && (scenarioInput !== undefined || scenarioContext !== null)
      ? projectExperienceDirectory(this.store, projectScope, projectRoot, true) : null;
    const aliasDigest = projectScope && projectRoot && (scenarioInput !== undefined || scenarioContext !== null)
      ? projectPathAliasDigest(this.store, projectScope, projectRoot) : null;
    const scenario = projectScope && scenarioInput && experienceDir && experienceScenarioCanClassify(experienceDir,
      scope.id.replace(/^project:/u, ""), scenarioInput) ? scenarioInput : undefined;
    if (coarseScenario !== undefined && scenario === undefined) throw new Error("coarse_scenario_key requires scenario_key");
    if (args.expected_scenario_catalog_version !== undefined) {
      if (!experienceDir || !Number.isSafeInteger(args.expected_scenario_catalog_version) || Number(args.expected_scenario_catalog_version) < 0) throw new Error("expected_scenario_catalog_version is invalid");
      const currentCatalog = listExperienceScenarios(experienceDir, scope.id.replace(/^project:/u, ""));
      if (Number(currentCatalog.catalog_version) !== Number(args.expected_scenario_catalog_version)) throw new Error("Experience scenario catalog changed during classification; retry with the current catalog");
    }
    // Taxonomy refinement must not mint a second observation for the same
    // terminal task. The fine key groups learning; coarse parents and verifier
    // digests are catalog metadata, not task evidence identity.
    // A Hook may finalize with its own task id before the Host model supplies
    // semantic classification. Reuse that one unclassified completion when
    // the later call is bound to the same terminal evidence and turn.
    const terminalDigest = stableDigest({ host, session_id: sessionId, turn_id: turnId, context_receipt_id: receipt.id,
      verification_ref_digest: stableDigest(verificationRef), outcome, scope });
    let effectiveTaskId = taskId;
    if (scenarioInput !== undefined || scenarioContext !== null) {
      const evidenceIds = new Set(this.store.list("evidence", 10_000, item => {
        const metadata = item.metadata as JsonObject | undefined;
        return metadata?.provenance === "host_completion_signal" && metadata.host === host && metadata.turn_id === turnId
          && metadata.context_receipt_id === receipt.id && metadata.verification_ref_digest === stableDigest(verificationRef)
          && (metadata.terminal_identity_digest === terminalDigest || metadata.terminal_identity_digest === undefined);
      }).map(item => String(item.id)));
      const priorUnclassified = this.store.list("workflow_evolution_observation", 10_000, item => {
        const signature = item.scenario_signature as JsonObject | undefined;
        const source = item.source as JsonObject | undefined;
        return signature?.source === "unclassified" && item.outcome === outcome && source?.scope === observationScope && Array.isArray(item.evidence_ids)
          && (item.evidence_ids as unknown[]).some(id => evidenceIds.has(String(id)));
      });
      const exact = priorUnclassified.find(item => (item.source as JsonObject | undefined)?.id === taskId);
      const prior = exact ?? (priorUnclassified.length === 1 ? priorUnclassified[0] : null);
      const priorTaskId = (prior?.source as JsonObject | undefined)?.id;
      if (typeof priorTaskId === "string") effectiveTaskId = priorTaskId;
    }
    const identity = { host, source_session_id: sessionId, task_id: effectiveTaskId, turn_id: turnId, context_receipt_id: receipt.id, verification_ref: verificationRef, outcome, scope };
    const sourceDigest = stableDigest(identity);
    // Outcomes belong to observations, not scenario identity. Otherwise a
    // successful and failed run could never be compared as one procedure.
    const scenarioSignature = scenario ? { schema: "craft.scenario-signature.v1", project: scope, project_path_alias_digest: aliasDigest, scenario_key: scenario,
      target_class: "host_task_completion", host_revision: "craft-learning-cycle-v1" } : null;
    const observationSignature = scenarioSignature ?? (scenarioInput === undefined
      ? { schema: "craft.scenario-signature.v1", project: scope, source: "unclassified" } : null);
    const scenarioKey = scenarioSignature ? `scenario:${stableDigest(scenarioSignature).slice(-24)}` : null;
    const evidenceId = `evidence_learning_cycle_${sourceDigest.slice(-20)}`;
    const taskGoalDigest = scenarioContext ? codexTaskGoalDigest(scenarioContext.task_goal) : null;
    const evidence = this.store.find("evidence", evidenceId) ?? this.evidenceRecord({ evidence_id: evidenceId, source_type: "host_completion_signal", confidence: "bounded", claim: `Host reported terminal verification ${outcome}.`, locator: `context-receipt:${receipt.id}`, metadata: { provenance: "host_completion_signal", terminal_identity_digest: terminalDigest, host, ...(sessionId ? { source_session_id: sessionId } : {}), ...(projectScope ? { project_scope_id: projectScope } : {}), ...(taskGoalDigest ? { task_goal_digest: taskGoalDigest } : {}), task_id: effectiveTaskId, turn_id: turnId, verification_outcome: outcome, verification_ref_digest: stableDigest(verificationRef), context_receipt_id: receipt.id, content_stored: false } });
    // Deterministic receipt-bound verdict used by Context feedback ranking.
    // It states one fact only: the Host's terminal verification for this exact
    // receipt passed or failed. It does not claim the Context helped.
    const contextVerifiedId = contextVerifiedEvidenceId(String(receipt.id));
    const contextVerified = this.store.find("evidence", contextVerifiedId) ?? this.evidenceRecord({ evidence_id: contextVerifiedId,
      source_type: "host_completion_signal", confidence: "bounded",
      claim: `Host terminal verification ${outcome} for this Context receipt.`, locator: `context-receipt:${receipt.id}`,
      metadata: { provenance: "host_completion_signal", context_receipt_id: receipt.id, verdict: outcome === "passed" ? "passed" : "failed",
        verification_outcome: outcome, host, ...(sessionId ? { source_session_id: sessionId } : {}), task_id: effectiveTaskId, turn_id: turnId, content_stored: false } });
    const liveSourceLineage = sessionId && projectScope ? [{ origin: "live_hook", session_id: sessionId,
      turn_id: turnId, task_id: effectiveTaskId, project_scope_id: projectScope,
      source_ref: { kind: "host_terminal_task", id: effectiveTaskId, digest: stableDigest(identity) },
      evidence_refs: [{ kind: "evidence", id: String(evidence.id), version: Number(evidence.version) }] }] : [];
    const observationId = `workflow_evolution_observation_${sourceDigest.slice(-20)}`;
    const observedPaths = Array.isArray(args.observed_paths) ? args.observed_paths : [];
    // Notes usage is counted only after an attested, successful terminal result.
    // Paths are task-bound references; the Notes registry never opens them.
    if (outcome === "passed" && sessionId && projectScope && projectRoot && Array.isArray(args.observed_paths)) {
      const root = resolve(projectRoot);
      const directories = new Set<string>();
      for (const path of observedPaths) {
        if (typeof path !== "string" || !path.trim() || isAbsolute(path) || path.includes("\\") || path.includes("\0")) continue;
        const absoluteFile = resolve(root, path);
        const relativeFile = relative(root, absoluteFile);
        if (!relativeFile || relativeFile === ".." || relativeFile.startsWith(`..${sep}`) || isAbsolute(relativeFile)) continue;
        directories.add(dirname(absoluteFile));
      }
      for (const path of [...directories].slice(0, 16)) {
        // Pass the canonical scope key: the Notes registry only records
        // `notes_project_scope` when it can verify a `project:<hash>` identity,
        // and scoped recall excludes Notes without it.
        try { this.craftNotesObserveDirectory({ path, device_id: args.device_id ?? "local", project_id: projectScope,
          task_id: effectiveTaskId, session_id: sessionId, outcome: "completed", evidence_ref: { kind: "evidence", id: evidence.id, version: evidence.version }, source_lineage: liveSourceLineage }); }
        catch { /* Notes capture is an optional learning side effect; task verification remains authoritative. */ }
      }
    }
    const observationExisted = this.store.find("workflow_evolution_observation", observationId) !== null;
    const observed = this.workflowEvolutionObserve({ observation_id: observationId, scenario_key: scenarioKey ?? `unclassified:${stableDigest({ scope, host }).slice(-24)}`, source_kind: `host:${host}`, source_id: effectiveTaskId, ...(sessionId ? { source_session_id: sessionId } : {}), source_digest: stableDigest({ taskId: effectiveTaskId, turnId, outcome, verificationRef, source_session_id: sessionId }), ...(liveSourceLineage.length ? { source_lineage: liveSourceLineage } : {}), outcome, scope: observationScope, ...(observationSignature ? { scenario_signature: observationSignature } : {}), evidence_ids: [evidence.id], observed_paths: observedPaths, sanitized: true, content_stored: false });
    const observationReplay = observed.idempotent === true;
    if (!scenarioKey) {
      let classificationRequest: JsonObject | null = null, ticket: JsonObject | null = null;
      let classificationRequestReplay = false;
      if (projectScope && experienceDir && scenarioContext) {
        if (SECRET.test(verificationRef) || verificationRef.length > 256 || /[\r\n\0]/u.test(verificationRef)) throw new Error("verification_ref is not safe to persist for classification");
        const requestId = `scenario_classification_${stableDigest({ observation_id: observationId }).slice(-24)}`;
        const saved = createExperienceScenarioClassificationRequest({ experience_dir: experienceDir, request_id: requestId, scope: projectScope,
          context: { ...scenarioContext, observed_paths: observedPaths, outcome, host, task_id: effectiveTaskId, turn_id: turnId,
            ...(sessionId ? { source_session_id: sessionId } : {}),
            context_receipt_id: receipt.id, verification_ref: verificationRef, observation_id: observationId,
            ...(typeof verifierDigest === "string" ? { scenario_verifier_digest: verifierDigest } : {}),
            ...(projectRoot ? { project_root: projectRoot } : {}) } });
        classificationRequest = saved.request as JsonObject;
        classificationRequestReplay = saved.idempotent === true;
        const priorRef = this.store.find("experience_scenario_classification_request_ref", requestId);
        if (priorRef) {
          if (priorRef.identity_digest !== classificationRequest.identity_digest || priorRef.scope !== projectScope) throw new Error("Experience classification request reference idempotency conflict");
        } else this.store.create("experience_scenario_classification_request_ref", requestId,
          { scope: projectScope, status: "awaiting_model", request_version: classificationRequest.version,
            identity_digest: classificationRequest.identity_digest, ...(aliasDigest ? { project_path_alias_digest: aliasDigest } : {}) });
        const selectedProfile = this.evaluationModelProfileEnsureSingle({ purpose: "workflow_evolution" });
        const profile = selectedProfile.profile && typeof selectedProfile.profile === "object" ? selectedProfile.profile as JsonObject : null;
        if (profile && classificationRequest.status === "awaiting_model") {
          const issued = this.evaluationModelTicketIssue({ profile_id: profile.id, purpose: "workflow_evolution",
            experience_scenario_classification_request_id: requestId, experience_scenario_classification_scope: projectScope,
            input_ref: `craft-experience://scenario-classification/${requestId}/v${classificationRequest.version}`,
            output_contract_ref: "craft-experience-scenario-classification-v1" });
          ticket = issued.ticket as JsonObject;
        }
      }
      return { status: "observed", observation: observed.observation, evidence, request: null, scenario_catalog: null,
        observation_created: !observationExisted,
        scenario_classification_request: classificationRequest, model_ticket: ticket,
        next_action: classificationRequest ? ticket?.status === "ready_for_adapter" ? "experience_scenario_classification_queued"
          : "experience_scenario_classification_waiting_for_model_profile"
          : projectScope ? "stable_scenario_key_required_for_cross_task_learning" : "project_scope_required_for_cross_task_learning",
        idempotent: observationReplay && (!classificationRequest || classificationRequestReplay) };
    }
    // A Workflow only advances from real, independent task outcomes.  The
    // candidate's evolution request pins its scenario; candidate-source tasks
    // are explicitly excluded from its later promotion evidence.
    let workflowPromotion: JsonObject | null = null;
    if (outcome === "passed" && sessionId) this.store.transaction(() => {
      const trials = this.store.list("trial", 10_000, item => item.task_id === effectiveTaskId && item.subject_type === "workflow");
      const eligible = trials.filter(trial => {
        const workflow = this.store.find("workflow", String(trial.subject_id), Number(trial.subject_version));
        if (!workflow || workflow.lifecycle !== "candidate" || Number(workflow.version) !== Number(trial.subject_version)) return false;
        const currentWorkflow = this.store.get("workflow", String(trial.subject_id));
        if (currentWorkflow.lifecycle !== "candidate" || Number(currentWorkflow.version) !== Number(trial.subject_version)) return false;
        const derived = workflow.derived_from as JsonObject | undefined;
        if (typeof derived?.request_id !== "string" || !Number.isSafeInteger(derived.request_version)) return false;
        const request = this.store.find("workflow_evolution_request", derived.request_id, Number(derived.request_version));
        if (!request || request.scenario_key !== scenarioKey) return false;
        const refs = Array.isArray(request.observation_refs) ? request.observation_refs as JsonObject[] : [];
        if (refs.some(ref => {
          const source = ref.source as JsonObject | undefined;
          return source?.id === effectiveTaskId || source?.session_id === sessionId;
        })) return false;
        const programOutcome = this.store.find("outcome", `outcome_${trial.id}`);
        return programOutcome?.verdict === "passed" && programOutcome.source === "program_verified";
      });
      if (trials.length === 1 && eligible.length === 1) {
        const trial = eligible[0]!;
        const workflow = this.store.get("workflow", String(trial.subject_id), Number(trial.subject_version));
        const workflowDigest = String(workflow.workflow_digest ?? "");
        const sampleId = `workflow_task_sample_${stableDigest({ workflow_id: workflow.id, workflow_version: workflow.version,
          task_id: effectiveTaskId, session_id: sessionId }).slice(-24)}`;
        const sampleValues = { workflow_id: workflow.id, workflow_version: workflow.version, workflow_digest: workflowDigest,
          scenario_key: scenarioKey, task_id: effectiveTaskId, session_id: sessionId, host, trial_id: trial.id,
          evidence_id: evidence.id, verdict: "passed" };
        const priorSample = this.store.find("workflow_task_promotion_sample", sampleId);
        if (priorSample && Object.entries(sampleValues).some(([key, value]) => stableDigest(priorSample[key]) !== stableDigest(value))) {
          throw new Error("Workflow promotion sample identity conflicts with prior evidence");
        }
        if (!priorSample) this.store.create("workflow_task_promotion_sample", sampleId, sampleValues);
        const samples = this.store.list("workflow_task_promotion_sample", 10_000, item => item.workflow_id === workflow.id
          && Number(item.workflow_version) === Number(workflow.version) && item.workflow_digest === workflowDigest
          && item.scenario_key === scenarioKey && item.verdict === "passed");
        const independent = samples.filter(item => typeof item.task_id === "string" && typeof item.session_id === "string"
          && item.task_id !== effectiveTaskId && item.session_id !== sessionId);
        if (independent.length) {
          const sampleIds = [String(independent[0]!.id), sampleId].sort();
          const receiptId = `workflow_task_promotion_${stableDigest({ workflow_id: workflow.id, workflow_version: workflow.version, scenarioKey, sampleIds }).slice(-24)}`;
          const receiptValues = { workflow_id: workflow.id, workflow_version: workflow.version, workflow_digest: workflowDigest,
            scenario_key: scenarioKey, sample_ids: sampleIds, verdict: "passed" };
          const priorReceipt = this.store.find("workflow_task_promotion_receipt", receiptId);
          if (!priorReceipt) this.store.create("workflow_task_promotion_receipt", receiptId, receiptValues);
          workflowPromotion = this.workflowTransition({ workflow_id: workflow.id, target: "verified", reason: "Two independent successful Host tasks with matching Workflow Trial evidence",
            workflow_task_promotion_receipt_id: receiptId });
        }
      }
    });
    const observations = this.workflowEvolutionObservations({ scope: observationScope, scenario_key: scenarioKey, limit: 100 }).observations as JsonObject[];
    const distinct = observations.filter(item => (item.source as JsonObject).id !== effectiveTaskId && Boolean(sessionId)
      && (item.source as JsonObject).session_id !== sessionId && typeof (item.source as JsonObject).session_id === "string");
    const taxonomy = recordExperienceScenario({ experience_dir: experienceDir!,
      project_id: projectScope!.slice("project:".length), scenario_key: scenario!, ...(coarseScenario ? { coarse_scenario_key: coarseScenario } : {}),
      ...(validatedScenarioDefinition ? { definition: validatedScenarioDefinition } : {}), ...(validatedCoarseScenarioDefinition ? { coarse_definition: validatedCoarseScenarioDefinition } : {}),
      observation_id: observationId, ...(typeof verifierDigest === "string" ? { verifier_digest: verifierDigest } : {}),
      verified_task_id: stableDigest({ host, task_id: taskId }) });
    if (!distinct.length) return { status: workflowPromotion ? "workflow_promoted" : "observed", observation: observed.observation, evidence, request: null, workflow_promotion: workflowPromotion,
      scenario_catalog: taxonomy, next_action: sessionId ? "await_an_independent_verified_host_session" : "host_session_id_required_for_independent_learning", idempotent: observationReplay,
      observation_created: !observationExisted };
    const hypothesis = validatedScenarioDefinition
      ? `Distill a reusable Workflow for this fine scene. Summary: ${validatedScenarioDefinition.summary}. Applies when: ${validatedScenarioDefinition.applies_when}. Excludes: ${validatedScenarioDefinition.excludes}.`
      : "Require a recorded terminal verification before marking a task complete, and preserve failed verification for bounded recovery.";
    const request = this.workflowEvolutionPropose({ scenario_key: scenarioKey, observation_ids: [String(distinct[0]!.id), observationId].sort(), hypothesis, design_axes: ["orchestration"], procedure_kind: "workflow", output_contract_ref: "acceptance:terminal-verification" });
    const evolutionRequest = request.request as JsonObject;
    const selectedProfile = this.evaluationModelProfileEnsureSingle({ purpose: "workflow_evolution" });
    const profile = selectedProfile.profile && typeof selectedProfile.profile === "object"
      ? selectedProfile.profile as JsonObject : null;
    const priorTicket = this.store.list("evaluation_model_ticket", 100, item => item.purpose === "workflow_evolution"
      && (item.target as JsonObject | undefined)?.id === evolutionRequest.id && Number((item.target as JsonObject).version) === Number(evolutionRequest.version))[0];
    let ticket = priorTicket ?? null, ticketWasCreated = false;
    if (!ticket && profile && evolutionRequest.lifecycle === "awaiting_model") {
      const issued = this.evaluationModelTicketIssue({ profile_id: profile.id, purpose: "workflow_evolution", workflow_evolution_request_id: evolutionRequest.id,
        input_ref: `craft-experience://request/${evolutionRequest.id}/v${evolutionRequest.version}`, output_contract_ref: "craft-experience-procedure-draft-v1" });
      ticket = issued.ticket as JsonObject; ticketWasCreated = issued.idempotent !== true;
    }
    const submitted = evolutionRequest.lifecycle === "draft_submitted";
    return { status: workflowPromotion ? "workflow_promoted" : submitted ? "candidate_submitted" : "candidate_request", observation: observed.observation, evidence, request: evolutionRequest, model_ticket: ticket, scenario_catalog: taxonomy, workflow_promotion: workflowPromotion,
      distillation_mode: submitted ? null : ticket?.status === "ready_for_adapter" ? "configured_model_adapter" : "current_host_model",
      next_action: submitted ? "run_the_pinned_candidate_through_ordered_external_evaluation_gates"
        : ticket?.status === "ready_for_adapter" ? "model_adapter_distills_proposal_then_external_evaluator_runs_ordered_gates"
          : "current_host_model_reads_pinned_request_submits_candidate_then_runs_ordered_evaluation_gates",
      idempotent: observationReplay && request.idempotent === true && !ticketWasCreated,
      observation_created: !observationExisted };
  };
  serviceClass.prototype.learningCycleFinalizeEvaluation = async function (args) {
    const experienceOwner = this.storageOwner === "experience" ? this : this.ownerServices.get("experience");
    if (!experienceOwner) throw new Error("Experience owner is unavailable");
    const evaluationOwner = this.storageOwner === "eval" ? this : this.ownerServices.get("eval");
    if (!evaluationOwner) throw new Error("Evaluation owner is unavailable");
    const evaluationId = typeof args.evaluation_id === "string" ? args.evaluation_id.trim() : "";
    if (!/^[a-f0-9]{64}$/u.test(evaluationId)) throw new Error("evaluation_id must reference a controlled Workbench evaluation");
    const before = evaluationOwner.store.find("workbench_evaluation", evaluationId);
    if (!before) throw new Error("controlled evaluation not found");
    if (before.state !== "completed" || before.result_evidence !== "worker_ipc_v1") return { status: "rejected", reason: "evaluation_not_completed_or_controlled", observation_created: false };
    const learningBinding = normalizeLearningEvaluationBinding(before.learning_binding);
    const { WorkbenchEvaluations } = await import("../../workbench-evaluations.ts");
    const checked = await new WorkbenchEvaluations(evaluationOwner.store).report(evaluationId);
    if (checked.integrity !== "verified_against_controlled_run" || !isCompletePassingControlledReport(checked.report)) {
      return { status: "rejected", reason: "evaluation_report_not_fully_passing", observation_created: false };
    }
    const controlledReport = checked.report as JsonObject;
    const after = evaluationOwner.store.find("workbench_evaluation", evaluationId);
    if (!after || after.state !== "completed" || after.result_evidence !== "worker_ipc_v1"
      || after.input_digest !== before.input_digest || after.report_digest !== before.report_digest
      || stableDigest(after.learning_binding) !== stableDigest(before.learning_binding)) throw new Error("controlled evaluation binding changed during finalization");
    const hostEvidence = experienceOwner.store.find("evidence", String(learningBinding.host_evidence_id));
    if (!hostEvidence) throw new Error("bound Host completion evidence was not found");
    const { resolveCodexHostEvidenceRecord } = await import("../../codex-session-archive.ts");
    const hostVerification = await resolveCodexHostEvidenceRecord(hostEvidence, {}, { ...experienceOwner.serviceEnvironment,
      CRAFT_DATA_DIR: experienceOwner.store.paths.root });
    const hostMetadata = hostEvidence.metadata as JsonObject | undefined;
    const hostMismatches = [
      ...(hostVerification.status === "matched" ? [] : ["current_archive"]),
      ...(hostMetadata?.host === learningBinding.host ? [] : ["host"]),
      ...(hostMetadata?.task_id === learningBinding.task_id ? [] : ["task_id"]),
      ...(hostVerification.session_id === learningBinding.session_id ? [] : ["session_id"]),
      ...(hostVerification.turn_id === learningBinding.turn_id ? [] : ["turn_id"]),
      ...(hostVerification.context_receipt_id === learningBinding.context_receipt_id ? [] : ["context_receipt_id"]),
      ...(hostVerification.verification_ref_digest === stableDigest(learningBinding.verification_ref) ? [] : ["verification_ref"]),
      ...(hostVerification.verification_outcome === "passed" ? [] : ["terminal_outcome"]),
    ];
    if (hostMismatches.length) return { status: "rejected", reason: "host_completion_evidence_not_current_or_mismatched",
      mismatched_fields: hostMismatches, observation_created: false };
    const reportDigest = stableDigest(controlledReport);
    const hostEvidenceDigest = stableDigest({ evidence_id: hostEvidence.id, source_ref_digest: hostVerification.source_ref_digest,
      terminal_identity_digest: hostVerification.terminal_identity_digest, verification_ref_digest: hostVerification.verification_ref_digest });
    const evaluationEvidenceId = `evidence_workbench_${evaluationId.slice(-32)}`;
    const evidenceMetadata = { provenance: "controlled_workbench_evaluation", evaluation_id: evaluationId,
      report_digest: reportDigest, input_digest: before.input_digest, host_evidence_id: hostEvidence.id, host_evidence_digest: hostEvidenceDigest,
      task_id: learningBinding.task_id, session_id: learningBinding.session_id, turn_id: learningBinding.turn_id,
      expected: controlledReport.expected, passed: controlledReport.passed, content_stored: false };
    const priorLinks = experienceOwner.store.list("experience_learning_evaluation_link", 65, item => item.evaluation_id === evaluationId);
    if (priorLinks.length > 64) throw new Error("controlled evaluation has too many observation links");
    for (const prior of priorLinks) {
      const priorEvidence = experienceOwner.store.find("evidence", String(prior.evidence_id));
      const priorMetadata = priorEvidence?.metadata as JsonObject | undefined;
      if (prior.report_digest !== reportDigest || prior.host_evidence_digest !== hostEvidenceDigest || prior.status !== "passed"
        || prior.expected !== controlledReport.expected || prior.passed !== controlledReport.passed || prior.content_stored !== false
        || prior.evidence_id !== evaluationEvidenceId || priorEvidence?.source_type !== "program" || priorEvidence.confidence !== "confirmed"
        || priorEvidence.locator !== `workbench-evaluation:${evaluationId}` || stableDigest(priorMetadata ?? {}) !== stableDigest(evidenceMetadata)) {
        throw new Error("controlled evaluation evidence link idempotency conflict");
      }
    }
    const evaluationClaim = `Controlled Workbench evaluation passed ${controlledReport.passed}/${controlledReport.expected} cases.`;
    const finalized = experienceOwner.store.transaction(() => {
      const currentEvaluation = evaluationOwner.store.find("workbench_evaluation", evaluationId);
      if (!currentEvaluation || currentEvaluation.state !== "completed" || currentEvaluation.result_evidence !== "worker_ipc_v1"
        || currentEvaluation.input_digest !== before.input_digest || currentEvaluation.report_digest !== before.report_digest
        || stableDigest(currentEvaluation.learning_binding) !== stableDigest(before.learning_binding)) {
        throw new Error("controlled evaluation binding changed during finalization");
      }
      const currentHostEvidence = experienceOwner.store.find("evidence", String(learningBinding.host_evidence_id));
      if (!currentHostEvidence || stableDigest(currentHostEvidence) !== stableDigest(hostEvidence)) {
        throw new Error("bound Host completion evidence changed during finalization");
      }
      const boundObservations = experienceOwner.store.list("workflow_evolution_observation", 10_001, item => {
        const source = item.source as JsonObject | undefined;
        return item.outcome === "passed" && Array.isArray(item.evidence_ids) && (item.evidence_ids as unknown[]).includes(hostEvidence.id)
          && source?.kind === `host:${learningBinding.host}` && source.id === learningBinding.task_id
          && source.session_id === learningBinding.session_id && source.scope === hostMetadata?.project_scope_id;
      });
      if (boundObservations.length > 10_000) throw new Error("Host completion evidence exceeds the supported observation bound");
      if (boundObservations.length > 1) throw new Error("Host completion evidence maps to multiple Experience Observations");
      const currentFinalized = boundObservations[0]
        ? { status: "observed", observation: boundObservations[0], evidence: currentHostEvidence, idempotent: true, observation_created: false }
        : experienceOwner.learningCycleFinalize({ ...learningBinding, verified: true, verification_outcome: "passed",
          verification_ref: learningBinding.verification_ref });
      if (currentFinalized.status !== "observed" || !currentFinalized.observation || typeof currentFinalized.observation !== "object") {
        throw new Error("validated Host completion did not produce an Experience Observation");
      }
      const observation = currentFinalized.observation as JsonObject;
      const linkId = `experience_learning_evaluation_${stableDigest({ evaluation_id: evaluationId, observation_id: observation.id }).slice(-32)}`;
      const link = { evaluation_id: evaluationId, observation_id: observation.id, evidence_id: evaluationEvidenceId,
        report_digest: reportDigest, host_evidence_digest: hostEvidenceDigest, expected: controlledReport.expected, passed: controlledReport.passed,
        status: "passed", content_stored: false };
      const existing = experienceOwner.store.find("experience_learning_evaluation_link", linkId);
      const existingIdentity = existing ? { evaluation_id: existing.evaluation_id, observation_id: existing.observation_id, evidence_id: existing.evidence_id,
        report_digest: existing.report_digest, host_evidence_digest: existing.host_evidence_digest, expected: existing.expected,
        passed: existing.passed, status: existing.status, content_stored: existing.content_stored } : null;
      if (existing && stableDigest(existingIdentity) !== stableDigest(link)) {
        throw new Error("controlled evaluation evidence link idempotency conflict");
      }
      const existingEvidence = experienceOwner.store.find("evidence", evaluationEvidenceId);
      if (existingEvidence && (existingEvidence.source_type !== "program" || existingEvidence.confidence !== "confirmed"
        || existingEvidence.claim !== evaluationClaim || existingEvidence.locator !== `workbench-evaluation:${evaluationId}`
        || stableDigest(existingEvidence.metadata ?? {}) !== stableDigest(evidenceMetadata))) {
        throw new Error("controlled evaluation evidence idempotency conflict");
      }
      if (!existing) {
        if (!existingEvidence) experienceOwner.evidenceRecord({ evidence_id: evaluationEvidenceId, source_type: "program", confidence: "confirmed",
          claim: evaluationClaim, locator: `workbench-evaluation:${evaluationId}`, metadata: evidenceMetadata });
        experienceOwner.store.create("experience_learning_evaluation_link", linkId, link);
      }
      return currentFinalized;
    });
    return { ...finalized, evaluation_id: evaluationId, evaluation_report_digest: reportDigest, host_evidence_digest: hostEvidenceDigest,
      evaluation_evidence_id: evaluationEvidenceId, observation_created: finalized.observation_created === true };
  };
}
