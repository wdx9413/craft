import type { CraftService } from "../craft-service.ts";
import type { JsonObject } from "../../infrastructure/store.ts";
import { object, text } from "../../validation.ts";
import { stableDigest } from "../../digest.ts";
import { ProcedureDefinitionStore } from "@craft/capability-experience/procedure-definition";

/**
 * W3: turn a recorded graph deviation into a non-routeable candidate version.
 *
 * This never advances the current invocation or changes `current_version`. The
 * candidate is validated with the same graph control rules as a user-authored
 * graph, saved as an immutable procedure version, and synced to `test_version`.
 */
function applyPatch(definition: JsonObject, patch: JsonObject): JsonObject {
  const next = JSON.parse(JSON.stringify(definition)) as JsonObject;
  for (const [key, value] of Object.entries(patch)) {
    if (["nodes", "edges", "graph_control"].includes(key)) {
      if (!Array.isArray(value) && !object(value, `candidate_patch.${key}`)) throw new Error("Unsupported graph patch");
      if (Array.isArray(value) && value.length > 100) throw new Error("Graph patch exceeds bounded entries");
    }
    next[key] = value;
  }
  return next;
}

export function procedureGraphDeviationReplan(service: CraftService, args: JsonObject): JsonObject {
  return service.store.transaction(() => {
    const deviationId = text(args.deviation_id, "deviation_id");
    const deviation = service.store.get("procedure_graph_deviation", deviationId);
    if (deviation.host_execution_authority !== false) throw new Error("Deviation carries execution authority");
    const argsScope = text(args.scope, "scope");
    if (deviation.scope !== argsScope) throw new Error("Deviation scope mismatch");
    const run = service.store.get("procedure_invocation", text(args.invocation_id, "invocation_id"));
    if (run.scope !== argsScope || Number(run.version) !== args.expected_version) throw new Error("Deviation requires the current invocation version");
    if (String(deviation.invocation_id) !== String(run.id)) throw new Error("Deviation invocation mismatch");
    const patchDigest = stableDigest(args.candidate_patch);
    const decisionId = text(args.decision_id, "decision_id");
    const id = `procedure_graph_deviation_replan:${decisionId}`;
    const existing = service.store.find("procedure_graph_deviation_replan", id);
    if (existing) {
      if (existing.request_digest !== stableDigest(args) || existing.patch_digest !== patchDigest) throw new Error("Graph replan idempotency conflict");
      return { ...existing, idempotent: true, host_execution_authority: false };
    }
    const prior = service.store.find("experience_procedure", String(run.procedure_id));
    if (!prior || String(prior.id) !== String(run.procedure_id)) throw new Error("Procedure source unavailable");
    const definitionRef = object(prior.definition_ref, "procedure definition_ref");
    const fullDefinition = new ProcedureDefinitionStore(service.store).read(definitionRef as never);
    const definition = object(fullDefinition.definition, "procedure definition");
    const candidate = applyPatch(definition, object(args.candidate_patch, "candidate_patch"));
    const saved = service.procedureConfigurationSave({
      procedure_id: String(run.procedure_id), scope: argsScope, title: String(prior.title),
      procedure_kind: String(fullDefinition.kind) === "graph" ? "graph" : "workflow", definition: candidate, expected_version: Number(prior.version),
    });
    const graphProcedure = object(saved.procedure, "saved procedure");
    if (graphProcedure.routeable !== false || graphProcedure.lifecycle !== "candidate") throw new Error("Replan candidate must remain non-routeable");
    const manifest = {
      current_version: Number((saved as JsonObject).current_version ?? 0),
      test_version: (saved as JsonObject).test_version ?? null,
    };
    if (manifest.test_version === null) throw new Error("Replan candidate was not synced to test_version");
    const result = service.store.create("procedure_graph_deviation_replan", id, {
      id, deviation_id: deviationId, invocation_id: String(run.id), scope: argsScope,
      decision_id: decisionId, request_digest: stableDigest(args), patch_digest: patchDigest,
      candidate_procedure_id: String(graphProcedure.id), candidate_version: Number(graphProcedure.version),
      current_version: manifest.current_version, test_version: Number(manifest.test_version),
      status: "replan_proposed", host_execution_authority: false, content_stored: false,
    });
    service.store.updateIfVersion("procedure_graph_deviation", deviationId, Number(deviation.version), {
      ...deviation, status: "replan_proposed", candidate_ref: { kind: "experience_procedure", id: String(graphProcedure.id), version: Number(graphProcedure.version) },
    });
    return { ...result, candidate: graphProcedure, manifest, idempotent: false, host_execution_authority: false };
  });
}
