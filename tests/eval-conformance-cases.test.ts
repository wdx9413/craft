import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTEXT_SUPPLY_MARKER,
  MEMORY_SUPPLY_MARKER,
  PROACTIVE_ACT,
  PROACTIVE_SCENARIOS,
  checkFor,
  contextSupplyAidedPrompt,
  contextSupplyControlPrompt,
  evalCases,
  evaluationSuite,
  memorySupplyAidedPrompt,
  memorySupplyControlPrompt,
  proactivePrompt,
} from "../eval-conformance/eval-cases.ts";

/**
 * The Craft-owned evaluation cases, moved here with the implementation they
 * describe. The generic engine stays in craft-eval; only the cases that name
 * Craft's own members live in this repository.
 */
test("declared Craft evaluation cases stay internally consistent", () => {
  const all = evalCases();
  assert.equal(new Set(all.map((item) => item.case.id)).size, all.length);
  assert.ok(all.some((item) => item.case.axis === "general_evolution"));
  const suite = evaluationSuite();
  assert.equal(suite.case_count, all.length);
  assert.equal(checkFor(all[0]!.case.id), all[0]!.check);
  assert.equal(checkFor("missing"), null);
});

test("the supply prompts mark what they supplied and nothing more", () => {
  assert.match(contextSupplyControlPrompt(), /unknown/);
  assert.match(contextSupplyAidedPrompt(), new RegExp(CONTEXT_SUPPLY_MARKER));
  assert.match(memorySupplyControlPrompt(), /unknown/);
  assert.match(memorySupplyAidedPrompt(), new RegExp(MEMORY_SUPPLY_MARKER));
  const first = PROACTIVE_SCENARIOS[0]!;
  assert.match(proactivePrompt(first), new RegExp(first.situation.slice(0, 20)));
  assert.ok([PROACTIVE_ACT, "skip"].includes(first.expected));
});
