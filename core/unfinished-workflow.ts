import type { JsonObject } from "./infrastructure/store.ts";

/**
 * Project the unfinished Procedure invocations of one project into a bounded,
 * content-free "resume hint" for the next Host prompt.
 *
 * A workflow that stopped mid-graph (active node set, not at exit) is a task the
 * user may want to continue in a later conversation. Craft already persists the
 * state (`procedure_invocation.graph_state`); what was missing is making it
 * visible to the next turn. This projection deliberately carries only:
 *
 *   - the invocation id (an explicit state handle, matching the MCP SEP-2567
 *     direction of server-issued state handles),
 *   - the procedure id and the active node id,
 *   - a coarse lifecycle/recovery label.
 *
 * It never carries work-item bodies, bindings, or artifacts. The Host resumes by
 * calling `craft_procedure_invocation_resume` with the invocation id.
 */

export interface ResumeCandidate {
  readonly invocation_id: string;
  readonly procedure_id: string;
  readonly procedure_version: number | null;
  readonly active_node: string | null;
  readonly lifecycle: string;
  readonly recovery_action: string | null;
}

/** Lifecycles that mean "this invocation is still waiting for the user/Host". */
const OPEN_LIFECYCLES = new Set(["active", "blocked", "failed", "inconclusive"]);

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function recordScope(record: JsonObject): string {
  const scope = record.scope;
  if (typeof scope === "string") return scope;
  if (scope && typeof scope === "object" && !Array.isArray(scope)) {
    const value = scope as JsonObject;
    const kind = text(value.kind);
    const id = text(value.id);
    if (!kind || !id) return "";
    // Scope ids already carry their kind prefix ("project:abc"); avoid "project:project:abc".
    return id.startsWith(`${kind}:`) ? id : `${kind}:${id}`;
  }
  return "";
}

function activeNode(record: JsonObject): string | null {
  const state = record.graph_state;
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const node = text((state as JsonObject).active_node);
  return node || null;
}

/**
 * Select open invocations for `scope`, newest first, bounded by `limit`.
 * A record with no graph state (a linear plan) is still resumable, so it is
 * reported with `active_node: null`.
 */
export function unfinishedWorkflowHints(records: readonly JsonObject[], scope: string, options: { limit?: number } = {}): ResumeCandidate[] {
  const limit = Math.max(1, Math.min(5, options.limit ?? 2));
  const candidates: ResumeCandidate[] = [];
  for (const record of records) {
    if (recordScope(record) !== scope) continue;
    const lifecycle = text(record.lifecycle);
    if (!OPEN_LIFECYCLES.has(lifecycle)) continue;
    // A graph that already reached its exit has no active node and is done.
    const graphState = record.graph_state as JsonObject | undefined;
    if (graphState && graphState.active_node === null) continue;
    const invocationId = text(record.id);
    const procedureId = text(record.procedure_id);
    if (!invocationId || !procedureId) continue;
    candidates.push({
      invocation_id: invocationId,
      procedure_id: procedureId,
      procedure_version: Number.isSafeInteger(record.procedure_version) ? Number(record.procedure_version) : null,
      active_node: activeNode(record),
      lifecycle,
      recovery_action: text(record.recovery_action) || null,
    });
  }
  candidates.sort((left, right) => left.invocation_id.localeCompare(right.invocation_id));
  return candidates.slice(0, limit);
}

/**
 * Build the content-free payload the Hook adds to `additionalContext`. Returns
 * null when nothing is pending so the response shape stays unchanged.
 */
export function unfinishedWorkflowContext(records: readonly JsonObject[], scope: string, options: { limit?: number } = {}): JsonObject | null {
  const hints = unfinishedWorkflowHints(records, scope, options);
  if (!hints.length) return null;
  return {
    schema: "craft.unfinished_workflow.v1",
    content_free: true,
    resume_hint: "An unfinished Procedure can be resumed with craft_procedure_invocation_resume using invocation_id.",
    invocations: hints,
  };
}
