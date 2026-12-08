import assert from "node:assert/strict";
import test from "node:test";
import { TOOLS } from "../core/mcp.ts";
import { toolParamTypeLists } from "../core/mcp/tool-schema.ts";

/**
 * Parameter types are inferred from the parameter *name*, so the five name lists
 * are a global contract: a name may live in at most one of them. A name in two
 * lists is resolved silently by list order, and the advertised schema then
 * disagrees with whichever handler wanted the other type — `capabilities` was
 * once an object and an array at the same time while every handler demanded an
 * array.
 */
test("no parameter name is claimed by two type lists", () => {
  const claimed = new Map<string, string>();
  for (const [type, names] of Object.entries(toolParamTypeLists())) {
    for (const name of new Set(names)) {
      const previous = claimed.get(name);
      assert.equal(previous, undefined, `parameter ${name} is listed as both ${previous} and ${type}`);
      claimed.set(name, type);
    }
  }
});

/** Each type below was wrong once; the advertised schema is the contract a Host reads. */
test("advertised parameter types match what the handlers accept", () => {
  const property = (tool: string, param: string): string => {
    const found = TOOLS.find((item) => item.name === tool);
    assert.ok(found, `tool ${tool} is not advertised`);
    const properties = found.inputSchema.properties as Record<string, { type?: string }>;
    assert.ok(properties[param], `${tool} does not advertise ${param}`);
    return String(properties[param]!.type);
  };
  // Both consumers of `values` reject an array, so the schema must say object.
  assert.equal(property("craft_hatch_fields_complete", "values"), "object");
  assert.equal(property("craft_domain_kit_apply", "values"), "object");
  // Graph compile has always taken these as structured inputs.
  assert.equal(property("craft_graph_compile", "edges"), "array");
  assert.equal(property("craft_graph_compile", "outputs"), "object");
  assert.equal(property("craft_graph_compile", "checkpoint_policy"), "object");
  // The workflow graph surface.
  assert.equal(property("craft_workflow_graph_save", "graph"), "object");
  assert.equal(property("craft_workflow_graph_advance", "predicate_results"), "object");
  assert.equal(property("craft_workflow_graph_advance", "refs"), "array");
});
