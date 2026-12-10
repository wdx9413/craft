import type { JsonObject } from "../infrastructure/store.ts";
import { CraftOperationError } from "../operation-error.ts";
import { CONTEXT_TOOL_INTENTS } from "./tool-schema.ts";
import { ACTIVE_TOOLS } from "./tool-catalog.ts";
import { estimateTokens } from "../token-budget.ts";
import { parseToolName } from "../tool-plane.ts";
import { PROJECT_EVOLUTION_TOOLS } from "./evolution-tools.ts";

type ContextToolIntent = typeof CONTEXT_TOOL_INTENTS[number];
const DISCOVERY_TOOL_NAMES: Readonly<Record<ContextToolIntent, readonly string[]>> = {
  recall: ["craft_context_open", "craft_notes_context_resolve", "craft_context_resolution_resolve"],
  knowledge: ["craft_knowledge_search", "craft_knowledge_claim_get", "craft_context_open"],
  memory: ["craft_memory_recall", "craft_memory_ledger_get", "craft_context_open"],
  experience: ["craft_experience_scenario_list", "craft_learning_cycle_finalize", "craft_context_open"],
  evolution: ["craft_evolution_program_memory_get", "craft_evolution_program_memory_capture", "craft_context_open"],
};
const MAX_DISCOVERY_LIMIT = 5;
export const CONTEXT_DISCOVERY_MAX_LIMIT = MAX_DISCOVERY_LIMIT;
const TASK_TOOLS: Record<ContextToolIntent, string[]> = {
  evolution: [...PROJECT_EVOLUTION_TOOLS],
  recall: ["craft_notes_context_resolve", "craft_context_open", "craft_context_resolution_resolve", "craft_context_resolution_feedback",
    "craft_context_routing_render", "craft_context_ephemeral_record", "craft_context_ephemeral_search", "craft_context_ephemeral_purge",
    "craft_context_output_capture", "craft_context_compute", "craft_context_resume_checkpoint", "craft_context_resume_get",
    "craft_context_resume_resolve", "craft_context_stats", "craft_context_health", "craft_context_doctor", "craft_context_usage_statusline", "craft_capability_iteration_plan", "craft_capability_iteration_gaps", "craft_activation_proof_doctor",
    "craft_context_correction_list", "craft_context_correction_decide", "craft_experience_procedure_projection_get"],
  knowledge: ["craft_knowledge_search", "craft_knowledge_bootstrap_install", "craft_knowledge_source_list", "craft_knowledge_source_register", "craft_knowledge_source_ingest", "craft_knowledge_storage_reconcile", "craft_knowledge_scenario_list", "craft_knowledge_scenario_retire", "craft_knowledge_scenario_migration_propose", "craft_evidence_record", "craft_knowledge_claim_save", "craft_knowledge_session_evidence_record", "craft_knowledge_claim_get", "craft_knowledge_claim_list", "craft_knowledge_semantic_review_packet", "craft_knowledge_host_review", "craft_knowledge_auto_review", "craft_knowledge_promotion_policy_get", "craft_knowledge_evaluation_case_save", "craft_knowledge_evaluation_case_list", "craft_knowledge_evaluation_run", "craft_knowledge_evaluation_run_get", "craft_knowledge_evaluation_run_list", "craft_knowledge_task_effect_context", "craft_knowledge_task_effect_assess"],
  memory: ["craft_session_closeout", "craft_memory_recall", "craft_memory_governance", "craft_memory_capture_observed_fact", "craft_memory_capture_user_statement", "craft_memory_candidate_review", "craft_memory_ledger_remember_approved", "craft_memory_ledger_get", "craft_memory_ledger_list", "craft_memory_ledger_transition", "craft_memory_conflict_list", "craft_memory_conflict_resolve", "craft_memory_maintenance_run", "craft_memory_session_finalize"],
  experience: ["craft_experience_scenario_list", "craft_experience_scenario_retire", "craft_experience_scenario_migration_propose", "craft_learning_cycle_finalize", "craft_learning_cycle_evaluation_finalize", "craft_experience_runbook_capture", "craft_experience_runbook_revoke", "craft_experience_insight_correct", "craft_experience_observe", "craft_scope_identity_resolve_project", "craft_evaluation_model_profile_get", "craft_evaluation_model_ticket_list", "craft_experience_procedure_submit", "craft_experience_procedure_get", "craft_experience_procedure_projection_get", "craft_experience_learning_request_get", "craft_experience_learning_evaluation_dispatch", "craft_experience_learning_evaluation_dispatch_next", "craft_experience_learning_evaluation_dispatch_list", "craft_experience_learning_work_item_get", "craft_experience_learning_work_item_block", "craft_experience_learning_work_item_resume", "craft_experience_learning_work_item_evaluation_contract_bind", "craft_experience_learning_evaluation_run", "craft_experience_learning_evaluation_result", "craft_experience_graph_inspect", "craft_experience_graph_edit", "craft_procedure_plan", "craft_procedure_host_control", "craft_procedure_decision_evaluate", "craft_procedure_invocation_bind", "craft_procedure_invocation_dispatch", "craft_procedure_invocation_report", "craft_procedure_gate", "craft_procedure_invocation_get", "craft_procedure_invocation_transition", "craft_procedure_invocation_resume", "craft_procedure_graph_deviation_replan", "craft_learning_cycle_failure_revision"],
};

export const CONTEXT_ROUTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "craft_session_closeout",
  "craft_notes_qualification_run",
  ...Object.values(TASK_TOOLS).flat(),
  "craft_activation_proof_doctor", "craft_context_doctor", "craft_context_usage_statusline", "craft_capability_iteration_plan", "craft_capability_iteration_gaps",
]);

/** Discovery returns schemas that compact Hosts can invoke through craft_run. */
export function discoverContextTools(args: JsonObject): JsonObject {
  const intent = String(args.intent ?? "recall");
  if (!Object.hasOwn(TASK_TOOLS, intent)) throw new CraftOperationError("INVALID_INPUT", "input_validation",
    "Unsupported Context tool intent", { field: "intent", allowed: [...CONTEXT_TOOL_INTENTS] });
  const selectedIntent = intent as ContextToolIntent;
  const requestedLimit = args.limit;
  // The catalog says "limit defaults to 3 and is bounded to 5". An unlimited
  // default returned up to 22k tokens in one discovery and contradicted the
  // published contract, so default to the documented small subset.
  // Explicit opt-out for callers that need the full candidate catalog (e.g.
  // conformance tests); Hosts and agents always get the bounded default.
  if (args.include_all === true) {
    const names = new Set([...(TASK_TOOLS.recall!), ...TASK_TOOLS[selectedIntent]!]);
    const tools = ACTIVE_TOOLS.filter(tool => names.has(tool.name)).map(tool => {
      const { resource, operation } = parseToolName(tool.name);
      return { ...tool, syscall_route: { tool: "craft_run", arguments: { resource, operation, args: {} } } };
    });
    return { intent, limit: tools.length, total_candidates: tools.length, omitted_count: 0,
      tools, schema_estimated_tokens: estimateTokens(JSON.stringify(tools)), exact: false,
      changes_host_registration: false, route_contract: "Call craft_run with the returned resource and operation; put operation arguments under args." };
  }
  const limit = requestedLimit === undefined ? 3 : Number(requestedLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DISCOVERY_LIMIT) throw new CraftOperationError("INVALID_INPUT", "input_validation",
    "Context tool discovery limit is invalid", { field: "limit", minimum: 1, maximum: MAX_DISCOVERY_LIMIT });
  const names = new Set([...(TASK_TOOLS.recall!), ...TASK_TOOLS[selectedIntent]!]);
  const candidates = ACTIVE_TOOLS.filter(tool => names.has(tool.name));
  const preferredNames = DISCOVERY_TOOL_NAMES[selectedIntent];
  const preferred = candidates.filter(tool => preferredNames.includes(tool.name));
  const ordered = [...preferred, ...candidates.filter(tool => !preferred.includes(tool))];
  const tools = ordered.slice(0, limit).map(tool => {
    const { resource, operation } = parseToolName(tool.name);
    return { ...tool, syscall_route: { tool: "craft_run", arguments: { resource, operation, args: {} } } };
  });
  return { intent, limit, total_candidates: candidates.length, omitted_count: candidates.length - tools.length,
    tools, schema_estimated_tokens: estimateTokens(JSON.stringify(tools)), exact: false,
    changes_host_registration: false, route_contract: "Call craft_run with the returned resource and operation; put operation arguments under args." };
}
