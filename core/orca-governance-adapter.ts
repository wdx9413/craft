import type { CraftPaths } from "craft-common-store-local/paths";
import type { JsonObject } from "./infrastructure/store.ts";
import { projectIdentityFromRoot } from "./scope-identity.ts";
import { feedback, search } from "./self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "./self-evolution/storage.ts";
import type { FeedbackInput } from "./self-evolution/governance.ts";
import type { GovernanceRecord, ScopeEnvelope, SelfEvolutionReceipt } from "./self-evolution/types.ts";

export interface OrcaCommandRunner {
  run(argv: readonly string[], cwd?: string): Promise<unknown>;
}

export interface OrcaWorktree {
  readonly path: string;
  readonly branch?: string;
  readonly worktree_id?: string;
}

export interface OrcaContextOptions {
  readonly include_global?: boolean;
  readonly limit?: number;
  readonly canary_project_ids?: readonly string[];
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function worktreeFrom(value: unknown): OrcaWorktree {
  const root = object(value);
  const result = object(root.result);
  const worktree = object(result.worktree ?? root.worktree);
  const path = text(worktree.path ?? result.path ?? root.path);
  if (!path) throw new Error("orca worktree current did not return a worktree path");
  return {
    path,
    ...(text(worktree.branch) ? { branch: text(worktree.branch) } : {}),
    ...(text(worktree.id ?? worktree.worktree_id) ? { worktree_id: text(worktree.id ?? worktree.worktree_id) } : {}),
  };
}

export async function resolveOrcaWorktree(
  runner: OrcaCommandRunner,
  cwd: string,
): Promise<OrcaWorktree> {
  return worktreeFrom(await runner.run(["worktree", "current", "--json"], cwd));
}

export function orcaProjectScope(worktreePath: string): ScopeEnvelope {
  const identity = projectIdentityFromRoot(worktreePath);
  const canonical = identity.canonical_scope as { kind: "project"; id: string };
  return { visibility: "project", project_ids: [canonical.id] };
}

export function openOrcaGovernanceContext(
  paths: CraftPaths,
  worktreePath: string,
  scenarioKey: string,
  options: OrcaContextOptions = {},
): { scope: ScopeEnvelope; receipt: SelfEvolutionReceipt } {
  const scope = orcaProjectScope(worktreePath);
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, worktreePath) });
  const receipt = search(store, {
    scope_envelope: scope,
    scenario_key: scenarioKey,
    include_global: options.include_global === true,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.canary_project_ids === undefined ? {} : { canary_project_ids: options.canary_project_ids }),
  });
  return { scope, receipt };
}

export function recordOrcaFeedback(
  paths: CraftPaths,
  worktreePath: string,
  input: Omit<FeedbackInput, "scope_envelope">,
): GovernanceRecord {
  const scope = orcaProjectScope(worktreePath);
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, worktreePath) });
  return feedback(store, { ...input, scope_envelope: scope });
}
