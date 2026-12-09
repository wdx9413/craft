import type { JsonObject } from "../../infrastructure/store.ts";
import type { McpHandlerGroup } from "./handler-types.ts";
import { WorkflowGraphRuntime } from "../../workflow-graph-runtime.ts";
import type { CraftService } from "../craft-service.ts";

/**
 * The handlers behind the workflow graph tools.
 *
 * They are thin on purpose: the graph decides what may run next, and the
 * runtime's job is only to read and write the run's content-free state. A
 * handler that made a decision of its own would be a second rulebook, and the
 * two would disagree the first time a loop exhausted its budget.
 */
export function createWorkflowGraphHandlers(service: CraftService): McpHandlerGroup {
  const runtime = new WorkflowGraphRuntime(service.store);
  return {
    craft_workflow_graph_save: (args: JsonObject) => runtime.saveGraph(args),
    craft_workflow_graph_get: (args: JsonObject) => runtime.getGraph(args),
    craft_workflow_graph_start: (args: JsonObject) => runtime.startRun(args),
    craft_workflow_graph_status: (args: JsonObject) => runtime.runState(args),
    craft_workflow_graph_advance: (args: JsonObject) => runtime.advanceRun(args),
    craft_workflow_graph_approve: (args: JsonObject) => runtime.approve(args),
    craft_workflow_graph_resume: (args: JsonObject) => runtime.resumeRun(args),
    craft_workflow_graph_cancel: (args: JsonObject) => runtime.cancelRun(args),
    craft_loop_tick: (args: JsonObject) => runtime.loopTick(args),
  };
}
