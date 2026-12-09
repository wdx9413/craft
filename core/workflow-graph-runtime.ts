import { createHash, randomUUID } from "node:crypto";
import type { JsonObject } from "./infrastructure/store.ts";
import { CraftStore } from "./infrastructure/store.ts";
import {
  applyOutcome,
  approve,
  cancelRun,
  normalizeGraph,
  readyNodes,
  resumeRun,
  startRun,
  type GraphRunState,
  type NodeOutcome,
  type WorkflowGraph,
} from "craft-common-base/workflow-graph";

/**
 * The runtime behind the workflow graph tools.
 *
 * The graph itself is pure and lives in `craft-common-base/workflow-graph`; this
 * class is the part that touches the store: it saves a graph, starts a run,
 * records a node's outcome, and keeps enough state to resume after a restart.
 *
 * Two rules shape everything here:
 *
 *  - **A run is content-free.** The store holds the graph, the statuses, the
 *    attempt counts and the digests. It never holds a step's output body, so a
 *    workflow record can be read, copied or reported without carrying the work.
 *  - **A run cannot be replayed into a different graph.** `resumeRun` compares
 *    the graph digest, so a workflow whose definition changed cannot resume on
 *    the old state; it has to be planned again.
 */
export interface WorkflowGraphRecord {
  readonly workflow_id: string;
  readonly version: number;
  readonly name: string;
  readonly graph_digest: string;
  readonly graph: JsonObject;
  readonly created_at: string;
}

export interface WorkflowRunRecord {
  readonly run_id: string;
  readonly workflow_id: string;
  readonly status: string;
  readonly graph_digest: string;
  readonly statuses: JsonObject;
  readonly attempts: JsonObject;
  readonly results: JsonObject;
  readonly approvals: readonly string[];
  readonly unlocked: readonly string[];
}

const RUN_KIND = "workflow_graph_run";
const GRAPH_KIND = "workflow_graph";

function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

const OUTCOME_STATUSES = new Set(["passed", "failed", "blocked"]);

/** A status outside the union would be neither a failure nor a pass, and the run would silently complete. */
function outcomeStatus(value: unknown): NodeOutcome["status"] {
  const status = text(value, "status");
  if (!OUTCOME_STATUSES.has(status)) throw new Error(`status must be passed, failed or blocked; got ${status}`);
  return status as NodeOutcome["status"];
}

/** Predicate results are what the caller observed; a non-boolean would route the graph on a guess. */
function predicateResults(value: unknown): Record<string, boolean> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("predicate_results must be an object of booleans");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, item] of entries) {
    if (typeof item !== "boolean") throw new Error(`predicate_results.${key} must be a boolean`);
  }
  return Object.fromEntries(entries) as Record<string, boolean>;
}

/** The row a run is stored as. One place, so the record and the state cannot drift. */
function runRow(record: JsonObject, state: GraphRunState): JsonObject {
  return {
    run_id: state.run_id,
    workflow_id: record.workflow_id,
    workflow_version: record.workflow_version,
    graph_digest: state.graph_digest,
    statuses: state.statuses as unknown as JsonObject,
    attempts: state.attempts as unknown as JsonObject,
    executions: state.executions as unknown as JsonObject,
    results: state.results as unknown as JsonObject,
    approvals: [...state.approvals],
    granted: [...state.granted],
    unlocked: [...state.unlocked],
    status: state.status,
    ...(state.terminal === undefined ? {} : { terminal: state.terminal as unknown as JsonObject }),
  };
}

/** The store fields a run record carries, and nothing else. */
function toRunState(record: JsonObject): GraphRunState {
  return {
    run_id: text(record.run_id, "run_id"),
    graph_digest: text(record.graph_digest, "graph_digest"),
    statuses: (record.statuses ?? {}) as JsonObject,
    attempts: (record.attempts ?? {}) as JsonObject,
    results: (record.results ?? {}) as JsonObject,
    approvals: Array.isArray(record.approvals) ? (record.approvals as string[]) : [],
    granted: Array.isArray(record.granted) ? (record.granted as string[]) : [],
    unlocked: Array.isArray(record.unlocked) ? (record.unlocked as string[]) : [],
    executions: (record.executions ?? {}) as JsonObject,
    status: text(record.status, "status"),
    ...(record.terminal === undefined ? {} : { terminal: record.terminal as never }),
  } as unknown as GraphRunState;
}

export class WorkflowGraphRuntime {
  readonly store: CraftStore;

  constructor(store: CraftStore) {
    this.store = store;
  }

  /** Validate and save a graph. Re-saving an identical graph is idempotent. */
  saveGraph(args: JsonObject): JsonObject {
    const workflowId = text(args.workflow_id ?? id("workflow_graph"), "workflow_id");
    const name = text(args.name ?? workflowId, "name");
    const graph = normalizeGraph(args.graph);
    const graphDigest = digest(graph);
    const identity = { workflow_id: workflowId, name, graph_digest: graphDigest, graph: graph as unknown as JsonObject };

    const existing = this.store.find(GRAPH_KIND, workflowId);
    if (existing) {
      if (existing.identity_digest !== digest(identity)) {
        throw new Error(`Workflow graph ${workflowId} already exists with a different definition; save it under a new id`);
      }
      return { workflow: existing, idempotent: true };
    }

    const record = this.store.create(GRAPH_KIND, workflowId, {
      ...identity,
      identity_digest: digest(identity),
    });
    return { workflow: record, idempotent: false };
  }

  getGraph(args: JsonObject): JsonObject {
    const workflowId = text(args.workflow_id, "workflow_id");
    const record = this.store.get(GRAPH_KIND, workflowId);
    const graph = normalizeGraph(record.graph);
    return { workflow_id: workflowId, version: Number(record.version), name: record.name, graph_digest: record.graph_digest, graph: graph as unknown as JsonObject };
  }

  /** Start a run over a saved graph. */
  startRun(args: JsonObject): JsonObject {
    const workflowId = text(args.workflow_id, "workflow_id");
    const record = this.store.get(GRAPH_KIND, workflowId);
    const graph = normalizeGraph(record.graph);
    const runId = text(args.run_id ?? id("workflow_run"), "run_id");
    const state = startRun(graph, runId);
    const saved = this.store.create(RUN_KIND, runId, runRow({ workflow_id: workflowId, workflow_version: Number(record.version) }, state));
    return { run: this.projectRun(saved), ready: [...readyNodes(graph, state)] };
  }

  /** The nodes a host may run next, and the state a checkpoint would carry. */
  runState(args: JsonObject): JsonObject {
    const runId = text(args.run_id, "run_id");
    const record = this.store.get(RUN_KIND, runId);
    const graph = this.graphOf(record);
    const state = toRunState(record);
    return { run: this.projectRun(record), ready: [...readyNodes(graph, state)], awaiting_approval: [...state.approvals] };
  }

  /** Record a node's observed outcome and compute what may run next. */
  advanceRun(args: JsonObject): JsonObject {
    const runId = text(args.run_id, "run_id");
    const record = this.store.get(RUN_KIND, runId);
    const graph = this.graphOf(record);
    const state = toRunState(record);
    const nodeId = text(args.node_id, "node_id");
    const outcome: NodeOutcome = {
      status: outcomeStatus(args.status),
      ...(args.reason === undefined ? {} : { reason: text(args.reason, "reason") }),
      ...(Array.isArray(args.refs) ? { refs: (args.refs as unknown[]).map((ref) => String(ref)) } : {}),
      ...(args.predicate_results === undefined ? {} : { predicate_results: predicateResults(args.predicate_results) }),
    };
    const next = applyOutcome(graph, state, nodeId, outcome);
    const saved = this.store.save(RUN_KIND, runId, runRow(record, next));
    return { run: this.projectRun(saved), ready: [...readyNodes(graph, next)], awaiting_approval: [...next.approvals] };
  }

  /** Record a human approval, releasing the gate. */
  approve(args: JsonObject): JsonObject {
    const runId = text(args.run_id, "run_id");
    const record = this.store.get(RUN_KIND, runId);
    const graph = this.graphOf(record);
    const state = toRunState(record);
    const next = approve(graph, state, text(args.node_id, "node_id"));
    const saved = this.store.save(RUN_KIND, runId, runRow(record, next));
    return { run: this.projectRun(saved), ready: [...readyNodes(graph, next)], awaiting_approval: [...next.approvals] };
  }

  /** Resume a run from its stored state, refusing a graph that changed. */
  resumeRun(args: JsonObject): JsonObject {
    const runId = text(args.run_id, "run_id");
    const record = this.store.get(RUN_KIND, runId);
    const graph = this.graphOf(record);
    const state = toRunState(record);
    const resumed = resumeRun(graph, state);
    const saved = this.store.save(RUN_KIND, runId, runRow(record, resumed));
    return { run: this.projectRun(saved), ready: [...readyNodes(graph, resumed)], awaiting_approval: [...resumed.approvals] };
  }

  /** Cancel a run. A cancelled run never resumes as running. */
  cancelRun(args: JsonObject): JsonObject {
    const runId = text(args.run_id, "run_id");
    const record = this.store.get(RUN_KIND, runId);
    const cancelled = cancelRun(this.graphOf(record), toRunState(record), "cancelled");
    const saved = this.store.save(RUN_KIND, runId, runRow(record, cancelled));
    return { run: this.projectRun(saved) };
  }

  /** Drive a Super Code loop run one tick through the graph.
   *
   * Only tick/done/stop actions are allowed; node_id, status, reason, refs
   * and predicate_results are hard-coded by this handler so the Stop hook
   * (which invokes this tool) can never forge an arbitrary graph advance.
   *
   *   tick   → node_id="body", status="passed", reason="continue",
   *            predicate_results={continue:false, completion:false}
   *   done   → node_id="body", status="passed", reason="completion",
   *            predicate_results={continue:false, completion:true}
   *   stop   → cancelRun
   *
   * The root argument is used only for a deterministic identity sanity check
   * against the run's graph inputs; it is never used to route node_id.
   */
  loopTick(args: JsonObject): JsonObject {
    const runId = text(args.run_id, "run_id");
    const action = text(args.action, "action");
    if (!["tick", "done", "stop"].includes(action)) {
      throw new Error(`loop_tick action must be tick, done or stop; got ${action}`);
    }
    // root is accepted for future deterministic identity checks but is not
    // used to route the graph advance: node_id is hard-coded to "body".
    if (args.root !== undefined && typeof args.root !== "string") {
      throw new Error("root must be a string when supplied");
    }

    const record = this.store.get(RUN_KIND, runId);
    const graph = this.graphOf(record);
    const state = toRunState(record);

    if (action === "stop") {
      const cancelled = cancelRun(graph, state, "stopped");
      const saved = this.store.save(RUN_KIND, runId, runRow(record, cancelled));
      return { run: this.projectRun(saved), ready: [...readyNodes(graph, cancelled)] };
    }

    let outcome: NodeOutcome;
    if (action === "tick") {
      outcome = {
        status: "passed",
        reason: "continue",
        predicate_results: { completion: false, incomplete: false },
      };
    } else {
      // done
      outcome = {
        status: "passed",
        reason: "completion",
        predicate_results: { completion: true, incomplete: false },
      };
    }
    const next = applyOutcome(graph, state, "body", outcome);
    const saved = this.store.save(RUN_KIND, runId, runRow(record, next));
    return { run: this.projectRun(saved), ready: [...readyNodes(graph, next)] };
  }

  /** The graph a run was started from. */
  private graphOf(record: JsonObject): WorkflowGraph {
    const workflow = this.store.get(GRAPH_KIND, text(record.workflow_id, "workflow_id"));
    return normalizeGraph(workflow.graph);
  }

  /** A content-free projection of a run: statuses and counts, never bodies. */
  private projectRun(record: JsonObject): JsonObject {
    const statuses = (record.statuses ?? {}) as JsonObject;
    const counts: Record<string, number> = {};
    for (const status of Object.values(statuses)) counts[String(status)] = (counts[String(status)] ?? 0) + 1;
    return {
      run_id: record.run_id,
      workflow_id: record.workflow_id,
      status: record.status,
      graph_digest: record.graph_digest,
      node_count: Object.keys(statuses).length,
      node_status_counts: counts,
      awaiting_approval: Array.isArray(record.approvals) ? record.approvals : [],
      effects_granted: Array.isArray(record.granted) ? record.granted : [],
      loop_attempts: record.attempts ?? {},
      ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
    };
  }
}
