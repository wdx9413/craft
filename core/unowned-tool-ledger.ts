/**
 * Unowned tools whose names sit in a capability-owned family.
 *
 * ADR-0016 says `owns` must be a true, deliberately narrow statement of who
 * implements a tool. A tool in a capability's name space that its `owns` regex
 * does not claim is either intentionally unowned (and listed here with a
 * reason) or a regex that silently drifted. The invariant test treats the
 * difference as a failure unless this ledger records it.
 */
export const UNOWNED_CAPABILITY_FAMILY_TOOLS: ReadonlySet<string> = new Set([
  "craft_experience_asset_inspect",
  "craft_experience_asset_restore",
  "craft_experience_candidate_list",
  "craft_experience_capture_build",
  "craft_experience_capture_decide",
  "craft_experience_conflict_clue_review",
  "craft_experience_graph_edit",
  "craft_experience_graph_inspect",
  "craft_experience_insight_correct",
  "craft_experience_learning_request_get",
  "craft_experience_mine",
  "craft_experience_pattern_create",
  "craft_experience_pattern_get",
  "craft_experience_pattern_list",
  "craft_experience_runbook_capture",
  "craft_experience_runbook_revoke",
  "craft_experience_scenario_classification_request_complete",
  "craft_experience_scenario_classification_request_get",
  "craft_experience_shadow_experiment_create",
  "craft_experience_shadow_experiment_evaluate",
  "craft_knowledge_asset_inspect",
  "craft_knowledge_asset_restore",
  "craft_knowledge_candidate_model_review",
  "craft_knowledge_conflict_resolve",
  "craft_knowledge_evaluation_case_adjudicate",
  "craft_knowledge_evaluation_case_list",
  "craft_knowledge_evaluation_case_save",
  "craft_knowledge_evaluation_run",
  "craft_knowledge_evaluation_run_get",
  "craft_knowledge_evaluation_run_list",
  "craft_knowledge_expiry_sweep",
  "craft_knowledge_interaction_candidate_get",
  "craft_knowledge_interaction_candidate_list",
  "craft_knowledge_interaction_candidate_revoke",
  "craft_knowledge_memory_bundle",
  "craft_knowledge_relation_save",
  "craft_knowledge_scenario_list",
  "craft_knowledge_scenario_migration_propose",
  "craft_knowledge_scenario_retire",
  "craft_knowledge_storage_reconcile",
  "craft_knowledge_task_effect_assess",
  "craft_knowledge_task_effect_context",
  "craft_memory_asset_inspect",
  "craft_memory_asset_restore",
  "craft_memory_capture_user_statement",
  "craft_memory_consolidate",
  "craft_memory_interaction_candidate_get",
  "craft_memory_interaction_candidate_list",
  "craft_memory_interaction_candidate_revoke",
  "craft_memory_maintenance_cycle",
  "craft_memory_maintenance_get",
  "craft_memory_maintenance_run",
  "craft_memory_maintenance_schedule",
  "craft_memory_maintenance_signal",
  "craft_memory_promotion_run",
  "craft_memory_remember",
  "craft_memory_remember_episode",
  "craft_memory_resolve",
  "craft_memory_search",
  "craft_memory_transition",
  "craft_project_archive",
  "craft_project_bundle_export",
  "craft_project_bundle_verify",
  "craft_project_decision_save",
  "craft_project_experience_record",
  "craft_project_goal_save",
  "craft_project_material_bind",
  "craft_project_outcome_record",
  "craft_project_policy_get",
  "craft_project_policy_list",
  "craft_project_policy_save",
  "craft_wiki_context_bundle_get",
  "craft_wiki_context_bundle_list",
  "craft_wiki_context_compile",
  "craft_wiki_page_get",
  "craft_wiki_page_list",
  "craft_wiki_page_refresh",
  "craft_wiki_page_save",
]);

/** Families whose unclaimed members must be listed individually above. */
export const STRICT_OWNERSHIP_FAMILIES = ["craft_memory_", "craft_experience_", "craft_knowledge_", "craft_wiki_", "craft_project_"] as const;

/**
 * All other unowned tools: core, host and workflow surfaces that no capability
 * implements. This prefix is a taxonomy, not an exception switch — the strict
 * families above cannot hide behind it.
 */
export const UNOWNED_CORE_FAMILIES: ReadonlyArray<{ prefix: string; reason: string }> = [
  { prefix: "craft_", reason: "core/host/workflow tool outside the capability-owned families" },
];
