import assert from "node:assert/strict";
import test from "node:test";
import { craftEvalReportEligible, craftEvalVerdict } from "../core/self-evolution/craft-eval-bridge.ts";
import { validateVerdict } from "../core/self-evolution/verdict.ts";

const scope = { visibility: "global" as const, project_ids: ["project:one", "project:two", "project:three"] };

function report(overrides: Record<string, unknown> = {}) {
  return {
    run_id: "run-1", suite_id: "suite-1", expected: 5, recorded: 5, passed: 5, failed: 0,
    inconclusive: 0, invalid: 0, missing: 0, partition: "held_out",
    run_identity: { plan_digest: `sha256:${"a".repeat(64)}`, suite_digest: `sha256:${"b".repeat(64)}`,
      evidence_origin: "host_unverified", cases: [], runtime: {}, case_evidence: [] },
    subject: { id: "candidate", version: 2 },
    ...overrides,
  };
}

test("a complete craft-eval held-out report is eligible and yields a global verdict", () => {
  const value = report();
  const check = craftEvalReportEligible(value);
  assert.equal(check.eligible, true);
  assert.equal(check.matchedPairs, 5);
  const { verdict, matchedPairs } = craftEvalVerdict({ report: value, contentDigest: `sha256:${"c".repeat(64)}`, scopeEnvelope: scope });
  assert.equal(matchedPairs, 5);
  assert.equal(verdict.held_out, true);
  assert.equal(verdict.verified, true);
  assert.equal(verdict.verifier, "craft-eval");
  const validation = validateVerdict(verdict, { candidate: { id: "candidate", content_digest: `sha256:${"c".repeat(64)}`, version: 2,
    source_refs: [{ kind: "task_trace", session_id: "source-session", task_id: "source-task" }], scope_envelope: scope } as never,
    target: "global", requireHeldOut: true, now: verdict.evaluated_at });
  assert.equal(validation.allowed, true, JSON.stringify(validation.reasons));
});

test("incomplete, failed and synthetic reports cannot authorize promotion", () => {
  assert.match(craftEvalReportEligible(report({ recorded: 4 })).reasons.join(";"), /incomplete/u);
  assert.match(craftEvalReportEligible(report({ failed: 1, passed: 4 })).reasons.join(";"), /did not pass/u);
  assert.match(craftEvalReportEligible(report({ inconclusive: 1, passed: 4 })).reasons.join(";"), /non-passing/u);
  assert.match(craftEvalReportEligible(report({ expected: 2, recorded: 2, passed: 2 })).reasons.join(";"), /at least three/u);
  assert.match(craftEvalReportEligible(report({ flaky_cases: [{ case_id: "a" }] })).reasons.join(";"), /flaky/u);
  const synthetic = report({ run_identity: { plan_digest: `sha256:${"a".repeat(64)}`, suite_digest: `sha256:${"b".repeat(64)}`, evidence_origin: "synthetic_fixture" } });
  assert.match(craftEvalReportEligible(synthetic).reasons.join(";"), /synthetic/u);
});
