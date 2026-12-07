import assert from "node:assert/strict";
import test from "node:test";
import { evaluateMetaEvolutionProposal } from "../core/self-evolution/meta-evolution.ts";

const digest = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    object: "retrieval_weights",
    change: { keyword: 0.6, vector: 0.4 },
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    paired_verdict: { status: "eligible", held_out: true, baseline_digest: digest, candidate_digest: other,
      evidence_ref: "report:meta", evidence_digest: digest },
    rollback_ref: "meta:retrieval:previous",
    ...overrides,
  } as never;
}

test("meta-evolution allows only an allowlisted object with eligible paired held-out evidence", () => {
  const allowed = evaluateMetaEvolutionProposal(proposal());
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.object, "retrieval_weights");
  assert.equal(allowed.content_free, true);
});

test("meta-evolution rejects forbidden objects and incomplete evidence", () => {
  for (const object of ["identity", "frozen_floor", "permission_model", "evaluator_contract", "global_activation_policy", "budget_floor", "tracing", "unknown"]) {
    const decision = evaluateMetaEvolutionProposal(proposal({ object }));
    assert.equal(decision.allowed, false, object);
    assert.match(decision.reasons.join(" "), /meta-evolution/u);
  }
  const rejected = evaluateMetaEvolutionProposal(proposal({ paired_verdict: { status: "rejected", held_out: false,
    baseline_digest: digest, candidate_digest: other, evidence_ref: "", evidence_digest: "" }, rollback_ref: "" }));
  assert.equal(rejected.allowed, false);
  assert.match(rejected.reasons.join(" "), /eligible|held-out|evidence|rollback_ref/u);
});
