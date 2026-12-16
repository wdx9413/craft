import type { CraftService } from "../craft-service.ts";
import type { JsonObject } from "../../infrastructure/store.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { ExperienceLearningEvaluation } from '@craft/capability-experience/learning-evaluation';
import { ExperienceDeduplicationKernel } from "../../../core/experience-deduplication.ts";
import { ProcedureDefinitionStore } from '@craft/capability-experience/procedure-definition';
import { projectIdentityFromRoot } from "../../scope-identity.ts";
import { realpathSync } from "node:fs";
import { executeSteps, normalizeSteps, resolveInputs, safePath, substitute } from "../../workflow.ts";
import { stableDigest } from "../../digest.ts";
import { autoDemoteFromVerifiedHostFeedback } from "../host-feedback-procedure-demotion.ts";

declare module "../craft-service.ts" {
  interface CraftService {
    experienceLearningEvaluationDispatchNext(args: JsonObject): JsonObject;
    experienceLearningWorkItemGet(args: JsonObject): JsonObject;
    experienceLearningWorkItemBlock(args: JsonObject): JsonObject;
    experienceLearningWorkItemResume(args: JsonObject): JsonObject;
    experienceLearningWorkItemEvaluationContractBind(args: JsonObject): JsonObject;
    experienceLearningEvaluationRun(args: JsonObject): JsonObject;
    experienceRunbookCapture(args: JsonObject): JsonObject;
    experienceRunbookRevoke(args: JsonObject): JsonObject;
    experienceInsightCorrect(args: JsonObject): JsonObject;
  }
}

/** Local weak trust: run the project's own test command, bounded and content-free. */
function runLocalSelfAttestedEvaluation(projectRoot: string, input: JsonObject): JsonObject {
  const raw = process.env.CRAFT_LOCAL_EVALUATION_COMMAND;
  let command: string[];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : ["npm", "test"];
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 16 || parsed.some(value => typeof value !== "string" || !value)) {
      throw new Error();
    }
    command = parsed as string[];
  } catch {
    throw new Error("CRAFT_LOCAL_EVALUATION_COMMAND must be a JSON argv array");
  }
  const startedAt = Date.now();
  const result = spawnSync(command[0]!, command.slice(1), { cwd: projectRoot,
    timeout: 120_000, maxBuffer: 1_048_576, shell: process.platform === "win32", encoding: "buffer" });
  const exitCode = result.status;
  const passed = !result.error && exitCode === 0;
  const commandDigest = stableDigest({ command });
  return { passed,
    inputs_digest: stableDigest(input.inputs ?? {}),
    environment_digest: stableDigest({ command: commandDigest, exit_code: exitCode, signal: result.signal ?? null,
      stdout_digest: createHash("sha256").update(result.stdout ?? Buffer.alloc(0)).digest("hex"), elapsed_ms_bucket: Math.min(120_000, Math.round((Date.now() - startedAt) / 1000) * 1000) }),
    ...(passed ? {} : { failure_kind: result.error ? "LocalEvaluationUnavailable" : "LocalEvaluationFailed" }) };
}

/** Narrow public delegates for durable long-task progress and diagnostic learning. */
export function installDurableExperienceMethods(serviceClass: typeof CraftService): void {
  serviceClass.prototype.durableActionLoopCreate = function (args) { return this.durableActionLoops.create(args); };
  serviceClass.prototype.durableActionLoopNext = function (args) { return this.durableActionLoops.next(args); };
  serviceClass.prototype.durableActionLoopPropose = function (args) { return this.durableActionLoops.propose(args); };
  serviceClass.prototype.durableActionLoopDispatch = function (args) { return this.durableActionLoops.dispatch(args); };
  serviceClass.prototype.durableActionLoopReport = function (args) { return this.durableActionLoops.report(args); };
  serviceClass.prototype.durableActionLoopResume = function (args) { return this.durableActionLoops.resume(args); };
  serviceClass.prototype.durableActionLoopGet = function (args) { return this.durableActionLoops.get(args); };
  serviceClass.prototype.experienceLedgerObserve = function (args) { return this.experienceLedger.observe(args); };
  serviceClass.prototype.experienceLedgerCompile = function (args) { return this.experienceLedger.compile(args); };
  serviceClass.prototype.experienceLedgerPropose = function (args) { return this.experienceLedger.propose(args); };
  serviceClass.prototype.experienceLedgerEvaluate = function (args) { return this.experienceLedger.evaluate(args); };
  serviceClass.prototype.experienceLedgerDecide = function (args) { return this.experienceLedger.decide(args); };
  serviceClass.prototype.experienceLedgerGet = function (args) { return this.experienceLedger.get(args); };
  serviceClass.prototype.experienceDeduplicationRecord = function (args) { return new ExperienceDeduplicationKernel(this.store).record(args); };
  serviceClass.prototype.experienceDeduplicationFindByFactors = function (args) {
    const kernel = new ExperienceDeduplicationKernel(this.store);
    return { conclusions: kernel.findByFactors((args.factors as string[]) ?? [], typeof args.pool === "string" ? args.pool : "") };
  };
  serviceClass.prototype.experienceDeduplicationHasRefuted = function (args) {
    const kernel = new ExperienceDeduplicationKernel(this.store);
    return { refuted: kernel.hasRefutedCombination((args.factors as string[]) ?? [], typeof args.pool === "string" ? args.pool : "") };
  };
  serviceClass.prototype.experienceProcedureDraft = function (args) { return this.experienceProcedures.draft(args); };
  serviceClass.prototype.experienceRunbookCapture = function (args) { return this.experienceProcedures.runbookCapture(args); };
  serviceClass.prototype.experienceRunbookRevoke = function (args) { return this.experienceProcedures.runbookRevoke(args); };
  serviceClass.prototype.experienceInsightCorrect = function (args) { return this.experienceProcedures.insightCorrect(args); };
  serviceClass.prototype.experienceProcedureGate = function (args) {
    return this.experienceProcedures.gate(args);
  };
  serviceClass.prototype.contextResolutionFeedback = function (args) {
    const result = this.contextResolution.feedback(args) as JsonObject;
    const feedback = result.feedback as JsonObject | undefined;
    const autoDemotions = autoDemoteFromVerifiedHostFeedback(feedback, this.store, this.experienceProcedures, this.evaluationContracts);
    return { ...result, auto_demotions: autoDemotions, procedure_release_changed: autoDemotions.length > 0 };
  };
  const learningEvaluation = function (service: CraftService): ExperienceLearningEvaluation {
    const evaluationOwner = service.ownerServices.get("eval");
    if (!evaluationOwner) throw new Error("Experience Learning Work Items require the Eval owner");
    const evaluation = new ExperienceLearningEvaluation(service.store);
    evaluation.setEvaluationContractSource(evaluationOwner.store);
    return evaluation;
  };
  serviceClass.prototype.experienceLearningEvaluationList = function (args = {}) { return new ExperienceLearningEvaluation(this.store).listPending(args); };
  serviceClass.prototype.experienceLearningEvaluationDispatch = function (args) { return new ExperienceLearningEvaluation(this.store).dispatch(args); };
  serviceClass.prototype.experienceLearningEvaluationDispatchNext = function (args) { return learningEvaluation(this).dispatchNext(args); };
  serviceClass.prototype.experienceLearningWorkItemGet = function (args) { return learningEvaluation(this).workItems.get(args); };
  serviceClass.prototype.experienceLearningWorkItemBlock = function (args) { return learningEvaluation(this).blockWorkItem(args); };
  serviceClass.prototype.experienceLearningWorkItemResume = function (args) { return learningEvaluation(this).resumeWorkItem(args); };
  serviceClass.prototype.experienceLearningWorkItemEvaluationContractBind = function (args) { return learningEvaluation(this).workItems.bindEvaluationContract(args); };
  serviceClass.prototype.experienceLearningEvaluationResult = function (args) {
    return this.store.transaction(() => {
      const dispatch = this.store.get("experience_evaluation_dispatch", String(args.dispatch_id ?? ""));
      if (dispatch.stage !== "held_out") return new ExperienceLearningEvaluation(this.store).result(args, (gateArgs) => this.experienceProcedures.gate(gateArgs));
      const contractId = typeof args.evaluation_contract_id === "string" ? args.evaluation_contract_id.trim() : "";
      const evaluationId = typeof args.evaluation_id === "string" ? args.evaluation_id.trim() : "";
      if (!contractId || !evaluationId) throw new Error("Held-out Procedure result requires evaluation_contract_id and evaluation_id from a trusted paired task-effect evaluator");
      const procedure = this.store.get("experience_procedure", String(dispatch.procedure_id), Number(dispatch.procedure_version));
      const candidateRef = { kind: "experience_procedure", id: String(procedure.id),
        version: Number(procedure.candidate_version ?? procedure.version), digest: String(procedure.definition_digest ?? "") };
      const evaluationOwner = this.ownerServices.get("eval") ?? (this.capabilityOwned ? null : this);
      if (!evaluationOwner) throw new Error("Held-out evaluation owner is unavailable");
      if (typeof dispatch.learning_work_item_id === "string") {
        const workItem = this.store.get("experience_learning_work_item", dispatch.learning_work_item_id);
        const pinned = workItem.evaluation_contract_ref as JsonObject | null;
        if (!pinned || pinned.kind !== "evaluation_contract" || pinned.id !== contractId
          || !Number.isSafeInteger(pinned.version) || !/^[0-9a-f]{64}$/u.test(String(pinned.digest ?? "").replace(/^sha256:/u, ""))) {
          throw new Error("Held-out Evaluation Contract does not match the Learning Work Item pin");
        }
        const pinnedContract = evaluationOwner.store.get("evaluation_contract", String(pinned.id), Number(pinned.version));
        if (pinnedContract.contract_digest !== pinned.digest) throw new Error("Held-out Evaluation Contract digest drifted from the Learning Work Item pin");
      }
      const verified = evaluationOwner.evaluationContracts.verifyTaskEffectEvaluation({ contract_id: contractId, evaluation_id: evaluationId, candidate_ref: candidateRef });
      if (verified.valid !== true) throw new Error("Held-out Procedure report is not valid, trusted, and bound to this candidate");
      const report = evaluationOwner.store.get("task_effect_evaluation", evaluationId);
      const contract = evaluationOwner.store.get("evaluation_contract", contractId);
      const shadowGate = this.store.list("experience_procedure_gate", 10_000,
        item => item.procedure_id === procedure.id && item.stage === "shadow")
        .sort((left, right) => Number(right.procedure_version) - Number(left.procedure_version))[0];
      const shadowEvidenceIds = Array.isArray(shadowGate?.evidence_ids) ? shadowGate.evidence_ids.map(String) : [];
      const scenarioContractDigest = shadowEvidenceIds.map(id => this.store.get("evidence", id).metadata as JsonObject | undefined)
        .map(metadata => metadata?.evaluation_contract_digest).find(value => typeof value === "string");
      if (typeof scenarioContractDigest !== "string") throw new Error("Held-out Procedure report requires a completed Shadow bound to a pinned scenario evaluation contract");
      const passed = verified.eligible === true;
      const routes = Array.isArray(procedure.entrypoints)
        ? (procedure.entrypoints as JsonObject[]).flatMap(entry => Array.isArray(entry.routes)
          ? (entry.routes as JsonObject[]).map(route => ({ entry_id: entry.id, exit_id: route.exit_id, subscenario_id: route.subscenario_id })) : [])
        : [];
      const routeEvidence = routes.length ? routes : [null];
      const evidenceIds = routeEvidence.map(route => {
        const evidenceId = `experience_task_effect_evidence_${stableDigest({ dispatch_id: dispatch.id, contract_id: contract.id,
          evaluation_id: report.id, route }).slice(-20)}`;
        const evaluator = report.evaluator as JsonObject;
        const evidence = this.evidenceRecord({ evidence_id: evidenceId, source_type: "program", confidence: "confirmed",
          claim: `Trusted paired task-effect evaluation ${passed ? "passed" : "failed"} for Experience Procedure Held-out.`,
          metadata: { experience_evaluation_dispatch_id: dispatch.id, procedure_id: procedure.id,
            procedure_version: procedure.version, procedure_definition_digest: procedure.definition_digest,
            definition_digest: procedure.definition_digest, baseline_version: dispatch.baseline_version ?? null,
            stage: "held_out", status: passed ? "passed" : "failed", evaluator_ref: `${String(evaluator.id)}@${String(evaluator.version)}`,
            environment_digest: String(report.evaluation_digest), evaluation_contract_digest: scenarioContractDigest,
            held_out_set_ref: `${String(contract.id)}:${String(contract.contract_digest)}`,
            independent_of_training: true, evaluation_contract_id: contract.id, task_effect_contract_digest: contract.contract_digest,
            evaluation_id: report.id, case_count: Array.isArray(report.pairs) ? report.pairs.length : 0,
            case_results_digest: String(report.evaluation_digest), workflow_run_ids: [], baseline_workflow_run_ids: [],
            ...(route ?? {}) } });
        this.store.save("evidence", String(evidence.id), { ...evidence, record_origin: "experience_evaluator" });
        return String(evidence.id);
      });
      return new ExperienceLearningEvaluation(this.store).result({ ...args, evidence_ids: evidenceIds },
        gateArgs => this.experienceProcedures.gate({ ...gateArgs, evaluation_contract_id: contractId, evaluation_id: evaluationId }));
    });
  };
  serviceClass.prototype.experienceLearningEvaluationRun = function (args) {
    const execute = (input: JsonObject): JsonObject => {
      const procedure = this.store.get("experience_procedure", String(input.procedure_id), Number(input.procedure_version));
      const reference = procedure.definition_ref as JsonObject;
      const definition = new ProcedureDefinitionStore(this.store).read(reference as never);
      if (definition.kind !== "workflow") throw new Error("Experience evaluator supports Workflow Procedures only");
      const sourceProposal = this.store.find("workflow_evolution_proposal", definition.proposal_ref.id, definition.proposal_ref.version);
      if (sourceProposal && sourceProposal.composition === undefined) {
        const sourceWorkflow = this.store.get("workflow", String(sourceProposal.workflow_id));
        if ((sourceWorkflow.derived_from as JsonObject | undefined)?.workflow_evolution_proposal_id !== sourceProposal.id
          || stableDigest({ inputs: sourceWorkflow.inputs, steps: sourceWorkflow.steps }) !== stableDigest({ inputs: definition.definition.inputs, steps: definition.definition.steps })) {
          throw new Error("Experience candidate Workflow drifted from its pinned Procedure definition");
        }
      }
      const projectRoot = realpathSync(String(input.project_root));
      const identity = projectIdentityFromRoot(projectRoot).canonical_scope as JsonObject;
      if (identity.id !== `project:${String(input.project_id)}`) throw new Error("Evaluation case root does not match the Procedure project");
      if (input.local_self_attested === true) {
        const local = runLocalSelfAttestedEvaluation(projectRoot, input);
        // Record the bounded local run so the gate can prove the attestation
        // came from this procedure's evaluator, not from a caller-authored label.
        const run = this.store.save("workflow_run", `experience_eval_run_${stableDigest({ dispatch_id: args.dispatch_id, case_id: input.case_id }).slice(-20)}`, {
          workflow_id: procedure.id, workflow_version: procedure.version, procedure_id: procedure.id, procedure_version: procedure.version,
          definition_digest: procedure.definition_digest, project_id: input.project_id,
          inputs_digest: local.inputs_digest, environment_digest: local.environment_digest,
          environment_stable: true, results: [{ id: "local-command", type: "command", passed: local.passed === true }],
          status: local.passed === true ? "passed" : "failed", evaluator_dispatch_id: args.dispatch_id, case_id: input.case_id,
          attestation_mode: "local_self_attested", independent: false,
        });
        return { ...local, workflow_run_id: run.id };
      }
      const inputValues = { ...(input.inputs as JsonObject) };
      const inputDefinitions = definition.definition.inputs as JsonObject[];
      if (inputDefinitions.some(item => item.name === "project_root") && inputValues.project_root === undefined) inputValues.project_root = projectRoot;
      const inputs = resolveInputs(inputDefinitions, inputValues);
      const steps = normalizeSteps(substitute(definition.definition.steps, inputs) as unknown[]);
      if (steps.some(step => step.side_effect !== "read_only")) throw new Error("Experience evaluator permits read-only Workflow steps only");
      const resourceDigest = (): string => stableDigest(steps.map(step => {
        if (step.type === "assertion" || step.type === "coverage_gate") {
          const relativePath = String(step.type === "coverage_gate" ? step.report ?? "coverage-summary.json" : step.path ?? "");
          const path = safePath(projectRoot, relativePath);
          try {
            const stat = statSync(path);
            return { id: step.id, path: relativePath, exists: true, kind: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
              ...(stat.isFile() ? { digest: `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` } : {}) };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { id: step.id, path: relativePath, exists: false };
            throw error;
          }
        }
        return { id: step.id, unsupported: true };
      }));
      const beforeDigest = resourceDigest();
      const rawResults = executeSteps(steps, projectRoot, new Set(["read_only"]));
      const afterDigest = resourceDigest();
      const environmentStable = beforeDigest === afterDigest;
      const results = rawResults.map(result => ({ id: result.id, type: result.type, passed: result.passed === true,
        ...(typeof result.error === "string" ? { error: result.error } : {}) }));
      const passed = environmentStable && results.length === steps.length && results.every(result => result.passed);
      const environmentDigest = stableDigest({ node: process.version, platform: process.platform, project_id: input.project_id,
        resource_digest_before: beforeDigest, resource_digest_after: afterDigest, environment_stable: environmentStable });
      const run = this.store.save("workflow_run", `experience_eval_run_${stableDigest({ dispatch_id: args.dispatch_id, case_id: input.case_id }).slice(-20)}`, {
        workflow_id: procedure.id, workflow_version: procedure.version, procedure_id: procedure.id, procedure_version: procedure.version,
        definition_digest: procedure.definition_digest, project_id: input.project_id, inputs_digest: stableDigest(inputs), environment_digest: environmentDigest,
        environment_stable: environmentStable, results, status: passed ? "passed" : "failed", evaluator_dispatch_id: args.dispatch_id, case_id: input.case_id,
      });
      return { passed, workflow_run_id: run.id, inputs_digest: stableDigest(inputs), environment_digest: environmentDigest };
    };
    return new ExperienceLearningEvaluation(this.store).run(args, execute,
      (root, projectId) => {
        const identity = projectIdentityFromRoot(realpathSync(root)).canonical_scope as JsonObject;
        if (identity.id !== `project:${projectId}`) throw new Error("Evaluation case root does not match the Procedure project");
      }, (evidence) => {
        const recorded = this.evidenceRecord(evidence);
        return this.store.save("evidence", String(recorded.id), { ...recorded, record_origin: "experience_evaluator" });
      }, (gateArgs) => this.experienceProcedures.gate(gateArgs));
  };
  serviceClass.prototype.procedureInvocationBind = function (args) { return this.procedureInvocations.bind(args); };
  serviceClass.prototype.procedureInvocationDispatch = function (args) { return this.procedureInvocations.dispatch(args); };
  serviceClass.prototype.procedureInvocationReport = function (args) {
    const reported = this.procedureInvocations.report(args), receipt = reported.receipt as JsonObject | undefined;
    if (!receipt || typeof receipt.host_session_id !== "string") return reported;
    const session = this.store.find("host_session", receipt.host_session_id), cycleId = session?.evolution_cycle_id;
    if (!session || typeof cycleId !== "string") return reported;
    let cycle = this.evolutionCycleGet({ cycle_id: cycleId }).cycle as JsonObject;
    if (cycle.stage === "act") {
      const observation = this.store.get("outcome_observation", String(receipt.observation_id));
      const hostState = this.hostSessionGet({ session_id: session.id }), events = hostState.events as JsonObject[];
      const terminal = events.find(event => event.sequence === session.next_sequence && ["session.completed", "session.failed", "session.cancelled"].includes(String(event.kind)));
      if (!terminal) throw new Error("Evolution Cycle cannot record feedback without a terminal Host event");
      const traceRefs = [
        { kind: "trace_event", id: String(terminal.trace_event_id), version: Number(terminal.trace_event_version) },
        { kind: "trace_event", id: String(observation.trace_event_id), version: Number(observation.trace_event_version) },
      ];
      const evidenceRefs = [
        { kind: "outcome_observation", id: String(observation.id), version: Number(observation.version) },
        ...(Array.isArray(observation.evidence_ids) ? observation.evidence_ids as string[] : []).map(id => {
          const evidence = this.store.get("evidence", id); return { kind: "evidence", id: String(evidence.id), version: Number(evidence.version) };
        }),
      ];
      cycle = this.evolutionCycleAdvance({ cycle_id: cycleId, expected_version: cycle.version, transition_id: `${cycleId}:feedback:${receipt.id}`,
        stage: "feedback", outcome: String(receipt.status), evidence_refs: evidenceRefs, trace_refs: traceRefs }).cycle as JsonObject;
    }
    if (cycle.stage === "feedback" && cycle.outcome === "passed") {
      cycle = this.evolutionCycleAdvance({ cycle_id: cycleId, expected_version: cycle.version, transition_id: `${cycleId}:attribute:${receipt.id}`,
        stage: "attribute" }).cycle as JsonObject;
    }
    return { ...reported, evolution_cycle: { cycle, status: cycle.stage === "feedback" ? "awaiting_failure_attribution" : "recorded" } };
  };
  serviceClass.prototype.procedureInvocationResume = function (args) { return this.procedureInvocations.resume(args); };
  serviceClass.prototype.procedureInvocationTransition = function (args) { return this.procedureInvocations.transition(args); };
  serviceClass.prototype.procedureInvocationGet = function (args) { return this.procedureInvocations.get(args); };
  serviceClass.prototype.procedureInvocationEvaluate = function (args) { return this.procedureInvocations.evaluate(args); };
  serviceClass.prototype.experienceProcedurePlan = function (args) { return this.experienceProcedures.plan(args); };
  serviceClass.prototype.experienceProcedureGet = function (args) { return this.experienceProcedures.get(args); };
  serviceClass.prototype.experienceProcedureList = function (args = {}) { return this.experienceProcedures.list(args); };
  serviceClass.prototype.experienceProcedureSkillExport = function (args) { return this.experienceProcedures.skillExport(args); };
}
