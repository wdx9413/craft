import type { CraftService } from "../craft-service.ts";
import type { JsonObject } from "../../infrastructure/store.ts";
import { object, text } from "../../validation.ts";
import { stableDigest } from "../../digest.ts";
import { ProcedureDefinitionStore } from "@craft/capability-experience/procedure-definition";

const SAFE_KEY = /^[A-Za-z0-9._:-]{1,192}$/u;
const SAFE_TEXT = /^[^\r\n\0]{1,1000}$/u;
const SECRET = /(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*[^\s]{4,}/iu;

function boundedText(value: unknown, name: string): string {
  const result = text(value, name);
  if (!SAFE_TEXT.test(result) || SECRET.test(result)) throw new Error(`${name} is unsafe or exceeds its size limit`);
  return result;
}

function readObservation(service: CraftService, id: string): JsonObject {
  const observation = service.store.get("workflow_evolution_observation", id);
  if (observation.lifecycle !== "accepted") throw new Error("Revision observations must be accepted");
  if (!Array.isArray(observation.evidence_ids) || !(observation.evidence_ids as unknown[]).length) throw new Error("Revision observations require Evidence references");
  return observation;
}

/**
 * W4: pin a failed observation to its recovery-passed observation and prepare a
 * bounded, content-free revision request. This does not mint a second terminal
 * observation and does not grant execution authority.
 */
export function learningCycleFailureRevision(service: CraftService, args: JsonObject): JsonObject {
  const failedId = text(args.failed_observation_id, "failed_observation_id");
  const recoveryId = text(args.recovery_observation_id, "recovery_observation_id");
  const procedureId = text(args.procedure_id, "procedure_id");
  return service.store.transaction(() => {
    if (failedId === recoveryId) throw new Error("A failure cannot be its own recovery");    if (failedId === recoveryId) throw new Error("A failure cannot be its own recovery");
    const failed = readObservation(service, failedId), recovery = readObservation(service, recoveryId);
    if (failed.outcome !== "failed" || recovery.outcome !== "passed") throw new Error("Revision requires failed then passed observations");
    const failedSource = object(failed.source, "failed observation source");
    const recoverySource = object(recovery.source, "recovery observation source");
    if (String(failedSource.kind) !== String(recoverySource.kind) || String(failedSource.scope) !== String(recoverySource.scope)) throw new Error("Revision observations must share Host kind and scope");
    if (String(failedSource.session_id) === String(recoverySource.session_id) || String(failedSource.id) === String(recoverySource.id)) throw new Error("Revision requires independent failure and recovery tasks");
    const scenarioKey = text(args.scenario_key, "scenario_key");
    if (!SAFE_KEY.test(scenarioKey)) throw new Error("scenario_key is invalid");
    const failedSignature = failed.scenario_signature as JsonObject | undefined;
    const recoverySignature = recovery.scenario_signature as JsonObject | undefined;
    if (stableDigest(failedSignature ?? null) !== stableDigest(recoverySignature ?? null)
      || String(failedSignature?.scenario_key ?? "") !== scenarioKey) throw new Error("Revision observations must share one scenario signature");
    const procedure = service.store.get("experience_procedure", procedureId);
    if (Number(procedure.version) !== args.expected_procedure_version) throw new Error("Revision requires the current procedure version");
    if (typeof procedure.content_digest !== "string" || !/^sha256:[a-f0-9]{64}$/iu.test(procedure.content_digest)) throw new Error("Revision base procedure has no checked content digest");
    if (String(args.base_content_digest ?? "") !== String(procedure.content_digest)) throw new Error("Revision base digest mismatch");
    const definitionRef = object(procedure.definition_ref, "procedure definition_ref");
    const definition = new ProcedureDefinitionStore(service.store).read(definitionRef as never);
    const target = object(args.target_ref, "target_ref");
    const targetKind = text(target.kind, "target_ref.kind");
    if (!["workflow_step", "graph_node"].includes(targetKind)) throw new Error("Unsupported revision target");
    const targetId = text(target.id, "target_ref.id");
    const targetDigest = text(target.expected_digest, "target_ref.expected_digest");
    if (!SAFE_KEY.test(targetId) || !/^sha256:[a-f0-9]{64}$/iu.test(targetDigest)) throw new Error("Revision target is invalid");
    let targetFound = false;
    const steps = (definition.definition as JsonObject).steps;
    for (const step of Array.isArray(steps) ? steps : []) {
      if (object(step, "definition step").id === targetId && String(stableDigest(step)) === targetDigest) targetFound = true;
    }
    const nodes = (definition.definition as JsonObject).nodes;
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (object(node, "definition node").id === targetId && String(stableDigest(node)) === targetDigest) targetFound = true;
    }
    if (!targetFound) throw new Error("Revision target does not match the base procedure definition");
    const revisedText = boundedText(args.revised_text, "revised_text");
    const lesson = boundedText(args.counterfactual_lesson, "counterfactual_lesson");
    const decisionId = text(args.decision_id, "decision_id");
    const id = `workflow_evolution_revision_${decisionId}`;
    const prior = service.store.find("workflow_evolution_revision", id);
    const payload = {
      failed_observation_ref: { kind: "workflow_evolution_observation", id: failedId, version: Number(failed.version), digest: stableDigest(failed), outcome: "failed" },
      recovery_observation_ref: { kind: "workflow_evolution_observation", id: recoveryId, version: Number(recovery.version), digest: stableDigest(recovery), outcome: "passed" },
      base_procedure_ref: { kind: "experience_procedure", id: procedureId, version: Number(procedure.version), digest: String(procedure.content_digest) },
      target_ref: { kind: targetKind, id: targetId, expected_digest: targetDigest },
      revised_text_digest: stableDigest(revisedText), counterfactual_lesson_digest: stableDigest(lesson),
    };
    if (prior) {
      const priorFields = Object.fromEntries(Object.keys(payload).map(key => [key, prior[key]]));
      if (stableDigest(priorFields) !== stableDigest(payload)) throw new Error("Revision idempotency conflict");
      return { revision: prior, idempotent: true, status: "revision_requested", host_execution_authority: false };
    }
    // Reuse the existing proposal engine without persisting the revised prose.
    // The request carries a bounded pointer; original text stays digest-only.
    const proposal = service.workflowEvolutionPropose({ scenario_key: scenarioKey,
      observation_ids: [failedId, recoveryId].sort(), hypothesis: `revision:${decisionId}:${stableDigest(revisedText)}`,
      design_axes: ["generation"], procedure_kind: "workflow", output_contract_ref: "acceptance:terminal-verification" });
    const request = object(proposal.request, "workflow evolution request");
    const revision = service.store.create("workflow_evolution_revision", id, {
      id, scope: String(failedSource.scope), decision_id: decisionId, status: "revision_requested",
      request_ref: { kind: "workflow_evolution_request", id: String(request.id), version: Number(request.version) },
      ...payload, evidence_ids: [...new Set([...(failed.evidence_ids as unknown[]), ...(recovery.evidence_ids as unknown[])])].map(String),
      host_execution_authority: false, content_stored: false,
    });
    return { revision, request, status: "revision_requested", next_action: "submit_the_pinned_patch_candidate_then_run_ordered_gates",
      idempotent: false, host_execution_authority: false };
  });
}
