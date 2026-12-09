import type { Tool } from "./tool-schema.ts";
import { tool } from "./tool-schema.ts";

/**
 * The workflow graph's public MCP surface.
 *
 * These tools drive a dynamic workflow: save a graph, start a run, report what
 * a node observed, release a human gate, and resume. Every tool is content-free
 * — a run record holds statuses, attempt counts and digests, never a node's
 * output body — so a workflow can be reported without carrying the work.
 *
 * The graph itself is bounded by construction: dependencies stay acyclic, and a
 * feedback edge (retry / loop / human resume) carries an attempt budget. A
 * caller therefore cannot express an unbounded loop, which is the difference
 * between a workflow and a spin.
 */
export const WORKFLOW_GRAPH_TOOLS: Tool[] = [
  tool("craft_workflow_graph_save",
    "Validate and save a workflow graph. Dependencies must be acyclic and every feedback edge (retry, loop, human resume) carries an attempt budget, so an unbounded loop cannot be expressed. Saving an identical graph under the same id is idempotent.",
    ["graph"], false, ["workflow_id", "name"]),
  tool("craft_workflow_graph_get",
    "Read one saved workflow graph and its digest. Read-only; returns the graph definition, never a run's output.",
    ["workflow_id"], true),
  tool("craft_workflow_graph_start",
    "Start a run over a saved workflow graph and report the nodes that may run next. A run is content-free: it records statuses, attempt counts and digests.",
    ["workflow_id"], false, ["run_id"]),
  tool("craft_workflow_graph_status",
    "Read one run's status, the nodes that may run next, and any gate waiting for a human. Read-only.",
    ["run_id"], true),
  tool("craft_workflow_graph_advance",
    "Record what a node observed and compute what may run next. A failed node with a matching retry edge is retried within its budget; a node whose loop edge was taken re-enters the loop target; an exhausted budget fails the run closed.",
    ["run_id", "node_id", "status"], false, ["reason", "refs", "predicate_results"]),
  tool("craft_workflow_graph_approve",
    "Release a human gate so the node behind it may run. A gate parks the run without consuming any loop budget.",
    ["run_id", "node_id"], false),
  tool("craft_workflow_graph_resume",
    "Resume a run from its stored state. A run whose graph changed since it started cannot resume and has to be planned again.",
    ["run_id"], false),
  tool("craft_workflow_graph_cancel",
    "Cancel a run. A cancelled run never resumes as running.",
    ["run_id"], false),
  /** Super Code loop tick: drives a loop run one step through the graph.
   *  Only tick/done/stop actions are allowed; node_id, status, reason, refs
   *  and predicate_results are hard-coded by the handler so the Stop hook
   *  can never forge an arbitrary graph advance.
   */
  tool("craft_loop_tick",
    "Drive a Super Code loop run one tick through the workflow graph. Only tick/done/stop actions are allowed; node_id, status, reason, refs and predicate_results are hard-coded by the handler. A terminal run cannot be advanced.",
    ["run_id", "action"], false, ["root"]),
];
