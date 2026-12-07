import assert from "node:assert/strict";
import test from "node:test";
import { unfinishedWorkflowContext, unfinishedWorkflowHints } from "../core/unfinished-workflow.ts";

const scope = "project:alpha";

function invocation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "invocation-1",
    procedure_id: "procedure:deploy",
    procedure_version: 2,
    scope: { kind: "project", id: "project:alpha" },
    lifecycle: "active",
    recovery_action: null,
    graph_state: { active_node: "node-build", visits: {}, traversals: {} },
    ...overrides,
  };
}

test("only open invocations in the requested scope become resume hints", () => {
  const hints = unfinishedWorkflowHints([
    invocation(),
    invocation({ id: "invocation-done", lifecycle: "completed" }),
    invocation({ id: "invocation-other", scope: { kind: "project", id: "project:beta" } }),
    invocation({ id: "invocation-blocked", lifecycle: "blocked", recovery_action: "graph_transition" }),
  ], scope);
  assert.deepEqual(hints.map(hint => hint.invocation_id), ["invocation-1", "invocation-blocked"]);
  assert.equal(hints[0]!.active_node, "node-build");
  assert.equal(hints[1]!.recovery_action, "graph_transition");
});

test("a graph that reached its exit is not a resume hint", () => {
  const hints = unfinishedWorkflowHints([
    invocation({ id: "invocation-exit", graph_state: { active_node: null } }),
    invocation({ id: "invocation-linear", graph_state: undefined }),
  ], scope);
  // A linear plan has no graph state and is still resumable; an exited graph is not.
  assert.deepEqual(hints.map(hint => hint.invocation_id), ["invocation-linear"]);
  assert.equal(hints[0]!.active_node, null);
});

test("the context projection is bounded, content-free and null when nothing is pending", () => {
  const context = unfinishedWorkflowContext([
    invocation({ id: "a" }), invocation({ id: "b" }), invocation({ id: "c" }), invocation({ id: "d" }),
  ], scope, { limit: 2 });
  assert.ok(context);
  assert.equal(context.content_free, true);
  assert.equal(context.schema, "craft.unfinished_workflow.v1");
  assert.equal((context.invocations as unknown[]).length, 2);
  // The hint must not leak bodies, bindings or artifacts.
  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes("bindings"), false);
  assert.equal(serialized.includes("artifacts"), false);
  assert.equal(unfinishedWorkflowContext([], scope), null);
  assert.equal(unfinishedWorkflowContext([invocation({ lifecycle: "completed" })], scope), null);
});
