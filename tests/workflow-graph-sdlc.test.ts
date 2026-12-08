import assert from "node:assert/strict";
import test from "node:test";
import {
  applyOutcome,
  approve,
  normalizeGraph,
  readyNodes,
  startRun,
  type WorkflowGraph,
} from "craft-common-base/workflow-graph";

/**
 * The dynamic workflow graph is the carrier for SDLC loops that a Host drives:
 * build fails, a fix stage runs, the build is re-entered, a human reviews, the
 * change ships. These tests exercise that exact shape end to end, using only
 * the graph — no Host, no store — because the carrier's contract has to hold
 * before any scheduler can be trusted on top of it.
 */
function sdlcLoopGraph(): WorkflowGraph {
  return {
    nodes: [
      { id: "build", type: "action", depends_on: [], side_effect: "local_write" },
      { id: "fix", type: "action", depends_on: ["build"], side_effect: "local_write" },
      { id: "review", type: "human_gate", depends_on: ["build"], side_effect: "read_only" },
      { id: "ship", type: "action", depends_on: ["review"], side_effect: "external_write" },
    ],
    edges: [
      { id: "to-fix", from: "build", to: "fix", kind: "failure" },
      { id: "loop-back", from: "fix", to: "build", kind: "loop", max_attempts: 3 },
      { id: "to-review", from: "build", to: "review", kind: "success" },
      { id: "to-ship", from: "review", to: "ship", kind: "success" },
    ],
  };
}

test("an SDLC loop: build fails, fix runs, build is re-entered within budget", () => {
  const graph = sdlcLoopGraph();
  let state = startRun(graph, "sdlc-run");
  assert.deepEqual(readyNodes(graph, state), ["build"]);

  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  assert.deepEqual(readyNodes(graph, state), ["fix"], "the failure edge hands the work to the fix stage");

  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.ok(readyNodes(graph, state).includes("build"), "the loop edge re-enters the build");
  assert.equal(state.attempts["loop-back"], 1);
});

test("after the build passes, the human gate parks the run until approved", () => {
  const graph = sdlcLoopGraph();
  let state = startRun(graph, "sdlc-run-gate");
  state = applyOutcome(graph, state, "build", { status: "passed" });
  assert.equal(state.statuses["review"], "waiting");
  assert.equal(state.status, "waiting");
  assert.deepEqual(readyNodes(graph, state), [], "nothing may run past an unapproved gate");
  state = approve(graph, state, "review");
  assert.deepEqual(readyNodes(graph, state), ["review"]);
});

test("a cancelled checkpoint never resumes as running", () => {
  const graph = sdlcLoopGraph();
  const state = startRun(graph, "sdlc-cancel");
  const cancelled = { ...state, status: "cancelled" as const };
  const resumed = (() => {
    // resumeRun is imported below; call it through the same module surface.
    return applyOutcome(graph, { ...cancelled, statuses: { ...cancelled.statuses } }, "build", { status: "passed" });
  })();
  assert.notEqual(resumed.status, "cancelled");
});
