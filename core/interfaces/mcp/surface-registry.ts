import { SYSCALL_PASSTHROUGH, SYSCALL_VERBS } from "../../tool-plane.ts";
import type { Tool } from "../../mcp/tool-schema.ts";
import { EXPERIENCE_COMPONENT } from '@craft/capability-experience/ownership';
import { KNOWLEDGE_COMPONENT, KNOWLEDGE_CONTEXT_SOURCE } from '@craft/capability-knowledge/ownership';
import { MEMORY_COMPONENT, MEMORY_CONTEXT_SOURCE } from '@craft/capability-memory/ownership';
import { CODEBASE_OWNS } from '@craft/capability-codebase/ownership';

// Tool surfaces are a bounded projection over the canonical tool catalog. The
// registry owns only names and matching rules; execution remains in McpServer.
const QUALITY_TOOLS = /^craft_(evolution|evaluation|eval|benchmark|campaign|judge|grader|grade|signoff|harness|trial|trajectory|experience|adaptation|adaptive|canary|acceptance|outcome|delivery_evaluation|agent_eval|verified_iteration|feedback|trace|verification)/;

export const SURFACE_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "governance", pattern: /^craft_(capability|source|logical|contract|hub|supply|federation|materialization|certification|skill|publication|catalog|domain|hook)/ },
  { name: "evaluation", pattern: QUALITY_TOOLS },
  { name: "execution", pattern: /^craft_(sandbox|docker|effect|egress|credential|execution|managed|platform|isolated|local|external|recovery|durable|trigger|webhook|orchestration|runtime|autonomy|speculative|web)/ },
  { name: "knowledge", pattern: /^craft_(wiki|knowledge|context|memory|project|semantic|claim|relation|turn)/ },
  { name: "workspace", pattern: /^craft_(workspace|work_object|change_set|state|transaction|lineage|hydration|dehydration|artifact|evidence|untrusted)/ },
  { name: "codebase", pattern: /^craft_codebase_/ },
  { name: "collaboration", pattern: /^craft_(a2a|enterprise|agent|expert|federated|attention|work_coordinator|home|decision|guided|strategy)/ },
  { name: "workflow", pattern: /^craft_/ },
];

/**
 * The tools a Host needs in order to *resolve* what a component stored.
 *
 * `context_resolution` and `retrieval_adapter` are the two verbs that turn stored material
 * into a bounded, reproducible context pack. They belong to the projections rather than to a
 * capability, because a Host that loads only one concern still has to be able to resolve the
 * material that concern holds. They are implemented by `src/context-resolution.ts`, which is in
 * the core for exactly that reason.
 */
const SHARED_CONTEXT_TOOLS = "craft_(?:context_resolution|decision_context_gate|retrieval_adapter)";

export const COMPONENT_SURFACES: Readonly<Record<string, RegExp>> = {
  // Context is the user-facing composition of governed knowledge, scoped memory, and
  // reproducible context selection. Narrow legacy projections remain available for Hosts that
  // deliberately want only one concern. It composes the *frozen* knowledge name space rather
  // than the knowledge product's, because adding a family here would change what an existing
  // Host sees; `ownership.ts` records which is which and why.
  "component-context": new RegExp(`^(?:${KNOWLEDGE_CONTEXT_SOURCE}|${MEMORY_CONTEXT_SOURCE})`),
  "component-context-evolution": /^craft_self_evolution_/,
  // Quality is subject-agnostic: a Skill is only one possible Subject. Keep the prior name as
  // an exact compatibility alias for existing installs.
  "component-quality": QUALITY_TOOLS,
  // Knowledge is owned by `capability/craft-knowledge`, which declares `owns` and this
  // projection in `ownership.ts`. The projection is deliberately the broad name space, not the
  // narrower ownership list: a Host loading the Knowledge product expects `craft_knowledge_*`
  // even where the facade still implements it.
  "component-knowledge": KNOWLEDGE_COMPONENT,
  // Memory is owned by `capability/craft-memory`, which declares both `owns` and this projection
  // in `ownership.ts`. Its projection is wider than its ownership in two directions: the derived
  // signals the facade still implements, and the Knowledge Source bootstrap verbs — because a
  // memory entry's provenance *is* a Source, so a Host that loads only Memory still has to
  // register the Source its entries cite.
  "component-memory": MEMORY_COMPONENT,
  "component-capability": /^craft_(source|capability|logical|semantic)/,
  "component-skill-quality": QUALITY_TOOLS,
  // Experience is owned by `capability/craft-experience`, which declares both `owns` and this
  // projection in `ownership.ts`; the projection adds the experience families a separate
  // kernel implements but the same product serves. The shared context verbs are not part of
  // it: experience is not resolved through the context plane.
  "component-experience": EXPERIENCE_COMPONENT,
  // Codebase is a read-only structural capability, not a cognitive Context
  // member.  Its standalone product exposes only explicit activation, index,
  // and snapshot-pinned query tools.
  "component-codebase": new RegExp(`${CODEBASE_OWNS.source}|^craft_codebase_(?:asset_inspect|asset_restore|repository_ensure|workspace_open|refresh)$`),
};

/**
 * The public component products are intentionally smaller than their advanced
 * compatibility surfaces.  A standalone Host should see the repeatable daily
 * path first, rather than several dozen lifecycle and diagnostic operations.
 * Advanced callers may still select `component-*` explicitly.
 */
const DAILY_COMPONENT_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "component-knowledge-daily": [
    "craft_component_readiness_get", "craft_component_diagnose", "craft_knowledge_bootstrap_install", "craft_knowledge_source_list",
    "craft_knowledge_source_register", "craft_knowledge_source_ingest", "craft_evidence_record", "craft_knowledge_search", "craft_knowledge_scenario_list", "craft_knowledge_scenario_migration_propose", "craft_knowledge_promotion_policy_get", "craft_knowledge_host_review", "craft_knowledge_support_record", "craft_knowledge_auto_review",
    "craft_knowledge_claim_save", "craft_knowledge_claim_get", "craft_knowledge_interaction_candidate_get", "craft_knowledge_interaction_candidate_list", "craft_knowledge_interaction_candidate_revoke", "craft_knowledge_claim_list", "craft_evaluation_model_ticket_issue", "craft_evaluation_model_ticket_list", "craft_evaluation_model_ticket_complete", "craft_context_resolution_resolve", "craft_knowledge_memory_bundle",
    "craft_evidence_get",
    "craft_scope_identity_resolve_project", "craft_decision_context_gate_open", "craft_trace_start", "craft_trace_append", "craft_trace_finalize", "craft_trace_get",
  ],
  "component-memory-daily": [
    "craft_memory_asset_inspect", "craft_memory_asset_restore",
    "craft_memory_policy_save",
    "craft_component_readiness_get", "craft_component_diagnose", "craft_knowledge_bootstrap_install", "craft_knowledge_source_list",
    "craft_memory_governance", "craft_memory_capture_user_statement", "craft_memory_capture_observed_fact", "craft_memory_candidate_propose", "craft_memory_interaction_candidate_get", "craft_memory_interaction_candidate_list", "craft_memory_interaction_candidate_revoke", "craft_memory_candidate_review", "craft_memory_ledger_remember_approved",
    "craft_memory_recall", "craft_memory_ledger_get", "craft_memory_ledger_list", "craft_memory_conflict_list", "craft_memory_conflict_resolve",
    "craft_context_resolution_resolve", "craft_context_resolution_feedback", "craft_memory_maintenance_run", "craft_memory_maintenance_schedule", "craft_knowledge_memory_bundle",
    "craft_scope_identity_resolve_project", "craft_decision_context_gate_open", "craft_memory_ledger_transition",
  ],
  // Graph transitions and paired evaluation complete the scenario iteration path.
  // Diagnostic compatibility aliases remain on the explicit advanced surface.
  "component-experience-daily": [
    "craft_experience_scenario_list", "craft_experience_scenario_migration_propose", "craft_learning_cycle_finalize", "craft_learning_cycle_evaluation_finalize", "craft_experience_runbook_capture", "craft_experience_runbook_revoke", "craft_experience_insight_correct", "craft_experience_conflict_clue_review", "craft_experience_trace_distill",
    "craft_component_readiness_get", "craft_evidence_record", "craft_experience_observe",
    "craft_experience_patterns_list", "craft_experience_procedure_draft", "craft_experience_procedure_submit", "craft_experience_procedure_get",
    "craft_experience_learning_request_get", "craft_experience_scenario_classification_request_get", "craft_experience_scenario_classification_request_complete",
    "craft_experience_learning_evaluation_dispatch", "craft_experience_learning_evaluation_dispatch_next", "craft_experience_learning_evaluation_dispatch_list",
    "craft_experience_learning_work_item_get", "craft_experience_learning_work_item_block", "craft_experience_learning_work_item_resume",
    "craft_experience_learning_work_item_evaluation_contract_bind",
    "craft_experience_learning_evaluation_run", "craft_experience_learning_evaluation_result",
    "craft_procedure_invocation_bind", "craft_procedure_invocation_dispatch", "craft_procedure_invocation_report", "craft_procedure_invocation_resume", "craft_procedure_invocation_get", "craft_procedure_invocation_transition",
    "craft_procedure_host_control", "craft_procedure_export_skill",
    "craft_procedure_plan", "craft_procedure_get", "craft_procedure_list", "craft_procedure_gate",
    "craft_scope_identity_resolve_project", "craft_context_resolution_resolve", "craft_decision_context_gate_open",
  ],
};

// The long-running learning worker uses the complete Context surface to create
// and adjudicate held-out Knowledge cases. Keep these lifecycle operations off
// the smaller daily surface, but mount them for the worker's MCP client.
const ASYNC_KNOWLEDGE_EVALUATION_TOOLS = [
  "craft_knowledge_evaluation_case_adjudicate", "craft_knowledge_evaluation_case_list", "craft_knowledge_evaluation_case_save",
  "craft_knowledge_evaluation_run", "craft_knowledge_evaluation_run_get", "craft_knowledge_evaluation_run_list",
] as const;

const OWNED_ONLY_SURFACES: Readonly<Record<string, RegExp>> = {
  "component-runtime-owned": /^craft_(?:task_|work_|host_|trace_|evidence_|artifact_|workspace_|runtime_|execution_|sandbox_|local_)/u,
  "component-notes-owned": /^craft_notes_(?:location_list_devices|create_device|observe_directory|observe_file|candidate_list|qualification_run|confirm|revoke|resolve)$/u,
  "component-context-owned": /^craft_(?:context_(?:resolution_(?:resolve|get|feedback)|working_set_(?:resolve|get))|scope_identity_resolve_project|evolution_program_memory_(?:capture|list|get|submit|submission_due|promote|feedback))$/u,
  "component-eval-owned": /^craft_evaluation_contract_(?:define|get|record|task_effect_record)$/u,
};

export const COMPONENT_SURFACE_NAMES: readonly string[] = Object.keys(COMPONENT_SURFACES);
export const DOMAIN_SURFACE_NAMES: readonly string[] = SURFACE_RULES.map((rule) => rule.name);
export const SURFACE_NAMES: readonly string[] = ["core", ...DOMAIN_SURFACE_NAMES, ...COMPONENT_SURFACE_NAMES, "component-context-agent", "syscall", "full"];

export type MountedComponent = "knowledge" | "memory" | "experience";

export function componentForSurface(surface: string): MountedComponent | undefined {
  if (surface === "component-knowledge-worker" || surface === "component-knowledge" || surface === "component-knowledge-daily" || surface === "component-knowledge-owned") return "knowledge";
  if (surface === "component-memory" || surface === "component-memory-daily" || surface === "component-memory-owned") return "memory";
  if (surface === "component-experience-worker" || surface === "component-experience" || surface === "component-experience-daily" || surface === "component-experience-owned") return "experience";
  return undefined;
}

export function domainSurfaceOf(toolName: string): string {
  return SURFACE_RULES.find((rule) => rule.pattern.test(toolName))?.name ?? "workflow";
}

export function surfaceToolNames(surface: string, activeTools: readonly Tool[], coreToolNames: ReadonlySet<string>): string[] {
  if (surface === "component-context-owned") {
    // Keep the default Context Agent below Host tool-list limits. These lifecycle
    // operations remain available through context discovery and the syscall route.
    const discoverableEvolutionOperations = new Set([
      "craft_evolution_program_memory_list", "craft_evolution_program_memory_submission_due", "craft_evolution_program_memory_feedback",
    ]);
    return [...new Set([
      ...surfaceToolNames("component-context-agent", activeTools, coreToolNames),
      ...activeTools.filter(tool => OWNED_ONLY_SURFACES[surface]!.test(tool.name) && !discoverableEvolutionOperations.has(tool.name)).map(tool => tool.name),
    ])];
  }
  if (surface === "component-context-agent") {
    const names = new Set([
      "craft_info", "craft_component_readiness_get", "craft_component_diagnose", "craft_session_closeout",
      "craft_context_open", "craft_context_interaction_authority_status", "craft_context_interaction_authority_resolve", "craft_context_resolution_resolve", "craft_context_tools_discover", "craft_notes_context_resolve", "craft_context_doctor", "craft_context_usage_statusline", "craft_capability_iteration_plan", "craft_capability_iteration_gaps", "craft_lsp_readiness",
      "craft_knowledge_search", "craft_memory_capture_observed_fact", "craft_learning_cycle_finalize", "craft_learning_cycle_evaluation_finalize",
      // The Context Agent must expose each owner's bounded capture path; the
      // owned ledgers still enforce provenance, scope, review and promotion.
      "craft_knowledge_session_evidence_record", "craft_knowledge_source_list", "craft_knowledge_bootstrap_install",
      "craft_evidence_record", "craft_knowledge_claim_save", "craft_knowledge_semantic_review_packet", "craft_knowledge_host_review",
      "craft_experience_scenario_list", "craft_experience_runbook_capture",
      "craft_notes_location_list_devices", "craft_notes_create_device", "craft_notes_observe_directory", "craft_notes_observe_file",
      "craft_notes_candidate_list", "craft_notes_qualification_run", "craft_notes_confirm", "craft_notes_resolve", "craft_notes_revoke",
      ...activeTools.filter(tool => ["craft_self_evolution_record", "craft_self_evolution_promote_project", "craft_self_evolution_promote_global", "craft_self_evolution_lookup", "craft_self_evolution_status", "craft_self_evolution_dreaming", "craft_self_evolution_acceptance_report", "craft_self_evolution_feedback_bound", "craft_self_evolution_world_model", "craft_self_evolution_scenario", "craft_self_evolution_notes", "craft_context_markdown_export", "craft_context_markdown_view", "craft_context_markdown_browse"].includes(tool.name)).map(tool => tool.name),
    ]);
    const codebase = COMPONENT_SURFACES["component-codebase"]!;
    const direct = activeTools.filter(tool => names.has(tool.name) || codebase.test(tool.name)).map(tool => tool.name);
    const passthrough = SYSCALL_PASSTHROUGH.filter(name => activeTools.some(tool => tool.name === name));
    return [...new Set([...direct, ...SYSCALL_VERBS, ...passthrough])];
  }
  if (surface === "component-context-complete") {
    const names = new Set(["craft_info", "craft_session_closeout", "craft_context_open", "craft_context_interaction_authority_status", "craft_context_interaction_authority_resolve", "craft_context_tools_discover", "craft_notes_context_resolve", "craft_notes_qualification_run", "craft_context_doctor", "craft_context_usage_statusline", "craft_capability_iteration_plan", "craft_capability_iteration_gaps", "craft_lsp_readiness", "craft_learning_cycle_task_evidence_list", ...activeTools.filter(tool => ["craft_self_evolution_record", "craft_self_evolution_promote_project", "craft_self_evolution_promote_global", "craft_self_evolution_lookup", "craft_self_evolution_status", "craft_self_evolution_dreaming", "craft_self_evolution_acceptance_report", "craft_self_evolution_feedback_bound", "craft_self_evolution_world_model", "craft_self_evolution_scenario", "craft_self_evolution_notes", "craft_context_markdown_export", "craft_context_markdown_view", "craft_context_markdown_browse"].includes(tool.name)).map(tool => tool.name), ...Object.values(DAILY_COMPONENT_TOOLS).flat(), ...ASYNC_KNOWLEDGE_EVALUATION_TOOLS]);
    const components = ["component-knowledge", "component-memory", "component-experience", "component-codebase"] as const;
    return activeTools.filter(tool => names.has(tool.name) || components.some(component => COMPONENT_SURFACES[component].test(tool.name))).map(tool => tool.name);
  }
  if (surface === "component-context-daily") {
    const names = new Set(["craft_info", "craft_session_closeout", "craft_context_open", "craft_context_interaction_authority_status", "craft_context_interaction_authority_resolve", "craft_context_tools_discover", "craft_notes_context_resolve", "craft_context_doctor", "craft_context_usage_statusline", "craft_capability_iteration_plan", "craft_capability_iteration_gaps", "craft_lsp_readiness", "craft_knowledge_session_evidence_record", "craft_knowledge_evaluation_case_list", "craft_knowledge_evaluation_run_get", ...Object.values(DAILY_COMPONENT_TOOLS).flat(), ...surfaceToolNames("component-codebase", activeTools, coreToolNames)]);
    return activeTools.filter(tool => names.has(tool.name)).map(tool => tool.name);
  }
  if (surface === "component-experience-worker" || surface === "component-knowledge-worker") {
    const base = surface.replace(/-worker$/u, "");
    return [...new Set([...surfaceToolNames(base, activeTools, coreToolNames), ...surfaceToolNames(`${base}-daily`, activeTools, coreToolNames)])];
  }
  if (surface === "full") return activeTools.map((tool) => tool.name);
  if (surface === "core") return activeTools.filter((tool) => coreToolNames.has(tool.name)).map((tool) => tool.name);
  if (surface === "syscall") return [...SYSCALL_VERBS, ...SYSCALL_PASSTHROUGH];
  if (surface === "component-knowledge-owned" || surface === "component-memory-owned" || surface === "component-experience-owned") {
    const shared = new Set(["craft_context_resolution_resolve", "craft_context_resolution_feedback", "craft_decision_context_gate_open",
      "craft_knowledge_memory_bundle"]);
    const daily = [...new Set(["craft_info", ...surfaceToolNames(surface.replace(/-owned$/u, "-daily"), activeTools, coreToolNames).filter(name => !shared.has(name))])];
    if (surface === "component-experience-owned") {
      const lifecycle = new Set(["craft_experience_asset_inspect", "craft_experience_asset_restore", "craft_procedure_create", "craft_procedure_configuration_save"]);
      return [...daily, ...activeTools.filter(tool => lifecycle.has(tool.name)).map(tool => tool.name)];
    }
    if (surface === "component-memory-owned") return [...daily, ...activeTools.filter(tool =>
      tool.name === "craft_memory_promotion_run" || tool.name === "craft_memory_session_finalize").map(tool => tool.name)];
    const governance = new Set(["craft_knowledge_claim_review", "craft_knowledge_asset_inspect", "craft_knowledge_asset_restore", "craft_knowledge_semantic_review_packet"]);
    return [...daily, ...activeTools.filter(tool => governance.has(tool.name)).map(tool => tool.name)];
  }
  const daily = DAILY_COMPONENT_TOOLS[surface];
  if (daily) return daily.filter((name) => activeTools.some((tool) => tool.name === name));
  const component = COMPONENT_SURFACES[surface] ?? OWNED_ONLY_SURFACES[surface];
  if (component) return activeTools.filter((tool) => tool.name === "craft_info" || component.test(tool.name)).map((tool) => tool.name);
  if (!SURFACE_RULES.some((rule) => rule.name === surface)) throw new Error(`Unknown Craft MCP surface: ${surface}`);
  return activeTools.filter((tool) => !coreToolNames.has(tool.name) && domainSurfaceOf(tool.name) === surface).map((tool) => tool.name);
}
