import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { McpServer } from "../core/mcp.ts";

/**
 * The workflow graph through the MCP boundary a Host actually uses.
 *
 * A tool that exists in the catalog is a claim; a tool that answers over the
 * wire is evidence. This drives the same `McpServer.handle` a Host drives, and
 * it checks the two things that matter about a workflow tool: the run is
 * content-free, and a loop cannot run forever.
 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-workflow-graph-mcp-"));
  const store = await new CraftStore(craftPaths(root)).open();
  const service = new CraftService(store);
  const server = new McpServer(service, "full");
  return {
    root,
    store,
    server,
    async call(name: string, args: Record<string, unknown>) {
      const response = await server.handle({ id: 1, method: "tools/call", params: { name, arguments: args } });
      const result = response!.result as { isError: boolean; content: { type: string; text: string }[] };
      const text = result.content.map((part) => part.text).join("");
      let payload: Record<string, unknown> = {};
      try {
        payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        // A refusal answers with a message rather than a document.
        payload = { message: text };
      }
      return { isError: result.isError, payload };
    },
  };
}

test("the workflow graph tools answer over MCP and keep the run content-free", async () => {
  const f = await fixture();
  try {
    const saved = await f.call("craft_workflow_graph_save", {
      workflow_id: "wf-mcp",
      name: "mcp workflow",
      graph: {
        nodes: [
          { id: "build", type: "action", depends_on: [], side_effect: "local_write" },
          { id: "fix", type: "action", depends_on: ["build"], side_effect: "local_write" },
          { id: "review", type: "human_gate", depends_on: ["build"], side_effect: "read_only" },
        ],
        edges: [
          { id: "to-fix", from: "build", to: "fix", kind: "failure" },
          { id: "loop-back", from: "fix", to: "build", kind: "loop", max_attempts: 2 },
          { id: "to-review", from: "build", to: "review", kind: "success" },
        ],
      },
    });
    assert.equal(saved.isError, false, JSON.stringify(saved.payload));
    assert.equal((saved.payload.workflow as { id: string }).id, "wf-mcp");

    const started = await f.call("craft_workflow_graph_start", { workflow_id: "wf-mcp" });
    assert.equal(started.isError, false);
    const runId = String((started.payload.run as { run_id: string }).run_id);
    assert.deepEqual(started.payload.ready, ["build"]);

    // A failing build hands the work to the fix stage.
    const failed = await f.call("craft_workflow_graph_advance", {
      run_id: runId, node_id: "build", status: "failed", reason: "test_failed",
    });
    assert.equal(failed.isError, false);
    assert.deepEqual(failed.payload.ready, ["fix"]);

    // The fix succeeds, and the loop edge re-enters the build within budget.
    const fixed = await f.call("craft_workflow_graph_advance", { run_id: runId, node_id: "fix", status: "passed" });
    assert.equal(fixed.isError, false);
    assert.ok((fixed.payload.ready as string[]).includes("build"));
    assert.equal((fixed.payload.run as { loop_attempts: Json }).loop_attempts !== undefined, true);

    // The run record carries statuses and counts, never a node's output.
    const status = await f.call("craft_workflow_graph_status", { run_id: runId });
    assert.equal(status.isError, false);
    const run = status.payload.run as { node_status_counts: Record<string, number>; node_count: number };
    assert.equal(run.node_count, 3);
    assert.ok(Object.keys(run.node_status_counts).length > 0);
    assert.equal(JSON.stringify(status.payload).includes("test_failed"), false);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a graph that could loop forever is refused at save time", async () => {
  const f = await fixture();
  try {
    const saved = await f.call("craft_workflow_graph_save", {
      workflow_id: "wf-unbounded",
      name: "unbounded",
      graph: {
        nodes: [
          { id: "a", type: "action", depends_on: [], side_effect: "local_write" },
          { id: "b", type: "action", depends_on: ["a"], side_effect: "local_write" },
        ],
        edges: [{ id: "again", from: "b", to: "a", kind: "loop" }],
      },
    });
    assert.equal(saved.isError, true, "a loop edge without a budget must not be accepted");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a condition edge routes on what the caller observed, and a bogus status is refused", async () => {
  const f = await fixture();
  try {
    const saved = await f.call("craft_workflow_graph_save", {
      workflow_id: "wf-condition",
      name: "condition",
      graph: {
        nodes: [
          { id: "check", type: "action", depends_on: [], side_effect: "read_only" },
          { id: "ship", type: "action", depends_on: ["check"], side_effect: "local_write" },
          { id: "rework", type: "action", depends_on: ["check"], side_effect: "local_write" },
        ],
        edges: [
          { id: "green", from: "check", to: "ship", kind: "condition", predicate_ref: "green" },
          { id: "red", from: "check", to: "rework", kind: "condition", predicate_ref: "red" },
        ],
      },
    });
    assert.equal(saved.isError, false, JSON.stringify(saved.payload));
    const started = await f.call("craft_workflow_graph_start", { workflow_id: "wf-condition" });
    const runId = String((started.payload.run as { run_id: string }).run_id);

    // Without the observation the graph cannot know which branch was taken.
    const blind = await f.call("craft_workflow_graph_advance", { run_id: runId, node_id: "check", status: "passed" });
    assert.equal(blind.isError, true);
    assert.match(String(blind.payload.message), /predicate_results/u);

    // A status outside the union is not a pass; it must be refused, not silently completed.
    const bogus = await f.call("craft_workflow_graph_advance", { run_id: runId, node_id: "check", status: "done" });
    assert.equal(bogus.isError, true);
    assert.match(String(bogus.payload.message), /passed, failed or blocked/u);

    const routed = await f.call("craft_workflow_graph_advance", {
      run_id: runId, node_id: "check", status: "passed", predicate_results: { green: true, red: false },
    });
    assert.equal(routed.isError, false, JSON.stringify(routed.payload));
    assert.deepEqual(routed.payload.ready, ["ship"]);
    const counts = (routed.payload.run as { node_status_counts: Record<string, number> }).node_status_counts;
    assert.equal(counts.skipped, 1, "the branch not taken is skipped");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an external effect cannot be advanced over MCP until a human grants it", async () => {
  const f = await fixture();
  try {
    const saved = await f.call("craft_workflow_graph_save", {
      workflow_id: "wf-effect",
      name: "effect",
      graph: { nodes: [{ id: "deploy", type: "action", depends_on: [], side_effect: "external_write" }], edges: [] },
    });
    assert.equal(saved.isError, false);
    const started = await f.call("craft_workflow_graph_start", { workflow_id: "wf-effect" });
    const runId = String((started.payload.run as { run_id: string }).run_id);
    assert.deepEqual(started.payload.ready, []);

    const bypass = await f.call("craft_workflow_graph_advance", { run_id: runId, node_id: "deploy", status: "passed" });
    assert.equal(bypass.isError, true, "a pending external node is not permission to run it");
    assert.match(String(bypass.payload.message), /not ready/u);

    const approved = await f.call("craft_workflow_graph_approve", { run_id: runId, node_id: "deploy" });
    assert.equal(approved.isError, false);
    assert.deepEqual(approved.payload.ready, ["deploy"]);
    const done = await f.call("craft_workflow_graph_advance", { run_id: runId, node_id: "deploy", status: "passed" });
    assert.equal(done.isError, false);
    assert.equal((done.payload.run as { status: string }).status, "completed");
    const status = await f.call("craft_workflow_graph_status", { run_id: runId });
    assert.deepEqual((status.payload.run as { effects_granted: string[] }).effects_granted, [], "the grant is one-shot");
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

type Json = Record<string, unknown>;
