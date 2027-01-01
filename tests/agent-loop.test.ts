import assert from "node:assert/strict";
import test from "node:test";
import { actionDigest, beginLoop, defineLoopLimits, observeStep } from "../core/agent-loop.ts";

const limits = defineLoopLimits();
const args = { query: "x", filter: { z: 2, a: [{ right: 4, left: 3 }] } };
const reordered = { filter: { a: [{ left: 3, right: 4 }], z: 2 }, query: "x" };
const step = { action: "search", args, progress_digest: "same-error", tokens: 10, now: 1 };

test("reordering nested argument keys stops a repeated failure on its second step", () => {
  let state = beginLoop(0);
  for (let now = 1; now <= 6 && state.status === "running"; now++) {
    state = observeStep(state, limits, { ...step, args: now % 2 ? args : reordered, now }).state;
  }
  assert.deepEqual([state.steps, state.halt_reason, state.tokens_used], [2, "repeated_action", 20]);
  assert.equal(state.last_action_digest, actionDigest(step.action, args));
});

test("only a host-classified read can repeat when the observed result changes", () => {
  const first = observeStep(beginLoop(0), limits, step);
  for (const retry of [args, reordered]) {
    const changed = { ...step, args: retry, progress_digest: "success", now: 2 };
    assert.equal(observeStep(first.state, limits, changed).halt_reason, "repeated_action");
    assert.equal(observeStep(first.state, limits, { ...changed, read_only: false }).halt_reason, "repeated_action");
    const next = observeStep(first.state, limits, { ...changed, read_only: true });
    assert.equal(next.halted, false);
    assert.equal(next.state.stalled_steps, 0);
    const repeated = observeStep(next.state, limits, { ...step, read_only: true, progress_digest: "success", now: 3 });
    assert.equal(repeated.halt_reason, "repeated_action");
  }
});

test("array order, argument values and tool names remain significant even on the same error", () => {
  const first = observeStep(beginLoop(0), limits, { ...step, args: { items: [1, 2] } });
  for (const change of [
    { args: { items: [2, 1] } },
    { args: { items: [1, "2"] } },
    { args: { items: [1, 3] } },
    { action: "lookup", args: { items: [1, 2] } },
  ]) {
    const next = observeStep(first.state, limits, { ...step, ...change, now: 2 });
    assert.equal(next.halted, false);
    assert.equal(next.state.stalled_steps, 1);
  }
});

test("distinct keys with equal collation order retain their values independently of insertion order", () => {
  const digest = actionDigest("search", { "é": 1, "e\u0301": 2 });
  assert.equal(digest, actionDigest("search", { "e\u0301": 2, "é": 1 }));
  assert.notEqual(digest, actionDigest("search", { "é": 2, "e\u0301": 1 }));
});

test("action identity respects JSON omissions, array slots and custom serialization", () => {
  assert.equal(actionDigest("search"), actionDigest("search", { missing: undefined }));
  assert.equal(actionDigest("search", { values: [undefined, , NaN] }), actionDigest("search", { values: [null, null, null] }));
  assert.notEqual(actionDigest("search", { values: [undefined] }), actionDigest("search", { values: [] }));
  assert.equal(actionDigest("search", { at: new Date(0) }), actionDigest("search", { at: "1970-01-01T00:00:00.000Z" }));
  assert.notEqual(actionDigest("search", { at: new Date(0) }), actionDigest("search", { at: new Date(1) }));
  assert.equal(actionDigest("search", { toJSON: (key: string) => ({ key }) }), actionDigest("search", { key: "args" }));
});

test("unserializable arguments fail closed instead of acquiring a shared fallback identity", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const invalid of [cycle, { n: 1n }]) {
    assert.throws(() => observeStep(beginLoop(0), limits, { ...step, args: invalid }), TypeError);
  }
});

test("omitted and empty arguments keep the original checkpoint identity", () => {
  const first = observeStep(beginLoop(0), limits, { action: "search", progress_digest: "same-error", now: 1 });
  assert.equal(first.state.last_action_digest, "sha256:57f02f6b543706572c1a6492613933ff51addc5d53658e4b718378ff554497dc");
  assert.equal(observeStep(first.state, limits, { ...step, args: {}, now: 2 }).halt_reason, "repeated_action");
});

test("a resumed loop recognizes the original serialized action in an older checkpoint", () => {
  const checkpoint = { ...observeStep(beginLoop(0), limits, step).state,
    last_action_digest: "sha256:6fa3b62cc6567c2ac2ecf09e17b10bb915ee42d0b52c3a192ddbe0d28ee16515" };
  assert.equal(observeStep(checkpoint, limits, { ...step, now: 2 }).halt_reason, "repeated_action");
});

test("a reordered repeat retains its place between the hard ceilings and the budget fuse", () => {
  const { state } = observeStep(beginLoop(0), limits, step);
  const repeat = { ...step, args: reordered, now: 2 };
  assert.equal(observeStep(state, defineLoopLimits({ max_wall_clock_ms: 1_000 }), { ...repeat, now: 1_001 }).halt_reason, "wall_clock");
  assert.equal(observeStep(state, defineLoopLimits({ max_tokens: 19 }), repeat).halt_reason, "token_limit");
  assert.equal(observeStep(state, defineLoopLimits({ max_steps: 1 }), repeat).halt_reason, "step_limit");
  assert.equal(observeStep(state, defineLoopLimits({ no_progress_limit: 1 }), repeat).halt_reason, "no_progress");
  const depleted = defineLoopLimits({ max_tokens: 20 });
  assert.equal(observeStep(state, depleted, repeat).halt_reason, "repeated_action");
  assert.equal(observeStep(state, depleted, { ...repeat, progress_digest: "success", read_only: true }).halt_reason, "budget_fuse");
});
