import type { GovernanceRecord, JsonObject, SelfEvolutionStore, ScopeEnvelope } from "./types.ts";

export const ACTIVATION_KIND = "self_evolution_global_activation";
export const POLICY_KIND = "self_evolution_project_global_policy";

export interface ActivationPointer {
  readonly id: "current";
  readonly record_id: string;
  readonly version: number;
  readonly digest: string;
  readonly activated_at: string;
  readonly approval_ref: string;
  readonly canary_passed: boolean;
  readonly generation: number;
}

export interface ProjectGlobalPolicy {
  readonly project_id: string;
  readonly allow_global: boolean;
  readonly allowed_domains: readonly string[];
  readonly canary_only: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function activateGlobal(store: SelfEvolutionStore, record: GovernanceRecord, approvalRef: string, now = new Date().toISOString()): ActivationPointer {
  if (record.status !== "global_current") throw new Error("activation requires global_current");
  const prior = store.find(ACTIVATION_KIND, "current", undefined, false) as unknown as ActivationPointer | null;
  const pointer: ActivationPointer = {
    id: "current",
    record_id: record.id,
    version: record.version,
    digest: record.content_digest,
    activated_at: now,
    approval_ref: text(approvalRef),
    canary_passed: true,
    generation: (prior?.generation ?? 0) + 1,
  };
  store.save(ACTIVATION_KIND, "current", pointer as unknown as JsonObject);
  return pointer;
}

export function currentActivation(store: SelfEvolutionStore): ActivationPointer | null {
  const row = store.find(ACTIVATION_KIND, "current", undefined, false);
  return row ? row as unknown as ActivationPointer : null;
}

export function rollbackActivation(store: SelfEvolutionStore, target: ActivationPointer, now = new Date().toISOString()): ActivationPointer {
  const prior = currentActivation(store);
  if (!prior) throw new Error("no current activation pointer");
  const restored: ActivationPointer = {
    ...target,
    id: "current",
    activated_at: now,
    generation: prior.generation + 1,
  };
  store.save(ACTIVATION_KIND, "current", restored as unknown as JsonObject);
  return restored;
}

export function saveProjectGlobalPolicy(store: SelfEvolutionStore, policy: ProjectGlobalPolicy): ProjectGlobalPolicy {
  if (!text(policy.project_id)) throw new Error("project_id is required");
  store.save(POLICY_KIND, policy.project_id, policy as unknown as JsonObject);
  return policy;
}

export function projectGlobalPolicy(store: SelfEvolutionStore, projectId: string): ProjectGlobalPolicy {
  const row = store.find(POLICY_KIND, text(projectId), undefined, false);
  if (!row) return { project_id: text(projectId), allow_global: false, allowed_domains: [], canary_only: true };
  const value = row;
  return {
    project_id: text(value.project_id) || text(projectId),
    allow_global: value.allow_global === true,
    allowed_domains: Array.isArray(value.allowed_domains) ? value.allowed_domains.filter((item): item is string => typeof item === "string") : [],
    canary_only: value.canary_only === true,
  };
}

export function globalVisible(
  store: SelfEvolutionStore,
  record: GovernanceRecord,
  scope: ScopeEnvelope | undefined,
  projectId: string,
): boolean {
  if (record.status !== "global_current" && record.status !== "global_canary") return false;
  const pointer = currentActivation(store);
  if (!pointer || pointer.record_id !== record.id || pointer.version !== record.version) return false;
  const policy = projectGlobalPolicy(store, projectId);
  if (!policy.allow_global) return false;
  if (record.status === "global_canary" && !policy.canary_only) return false;
  if (!policy.allowed_domains.includes(record.domain)) return false;
  if (scope?.visibility === "project" && !(scope.project_ids ?? []).includes(projectId)) return false;
  return true;
}
