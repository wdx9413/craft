import assert from "node:assert/strict";
import test from "node:test";
import { buildGovernanceMetrics } from "../core/self-evolution-metrics.ts";
import { accumulateCandidate, feedback, promoteProject } from "../core/self-evolution/governance.ts";
import type { EvaluationVerdict, GovernanceRecord, JsonObject, SelfEvolutionStore } from "../core/self-evolution/types.ts";

class MemoryStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();

  find(kind: string, id: string): JsonObject | null {
    return this.rows.get(`${kind}:${id}`) ?? null;
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    const row = { ...payload, id };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }

  save(kind: string, id: string, payload: JsonObject): JsonObject {
    const row = { ...payload, id };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }

  list(kind: string, limit = 20): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .slice(0, limit);
  }
}

function verdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:metrics",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:metrics",
    evidence_digest: `sha256:${"e".repeat(64)}`,
    evaluated_at: "2026-11-29T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

function makeCandidate(store: MemoryStore, scenario: string): GovernanceRecord {
  return accumulateCandidate(store, {
    asset_kind: "rule",
    asset_ref: { kind: "artifact", id: `artifact:${scenario}`, version: 1, digest: "sha256:metrics" },
    content_digest: "sha256:metrics",
    scenario_key: scenario,
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
  });
}

test("metrics count statuses, promotions, confirmed uses and human interventions", () => {
  const store = new MemoryStore();
  const current = makeCandidate(store, "current");
  promoteProject(store, { candidate_id: current.id, verdict: verdict(current) });
  feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "r1", session_id: "s1",
    task_id: "t1", turn_id: "u1", evidence_ref: "e1", status: "confirmed",
  });
  feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "r2", session_id: "s2",
    task_id: "t2", turn_id: "u2", evidence_ref: "e2", status: "confirmed", reason: "human: reviewed",
  });
  makeCandidate(store, "pending");

  const metrics = buildGovernanceMetrics(store.list("self_evolution_governance") as unknown as GovernanceRecord[]);
  assert.equal(metrics.total, 2);
  assert.equal(metrics.by_status.candidate, 1);
  assert.equal(metrics.by_status.project_confirmed, 1);
  assert.equal(metrics.promotion_count, 1);
  assert.equal(metrics.confirmed_uses, 2);
  assert.equal(metrics.human_interventions, 1);
  assert.equal(metrics.unverified_promotions, 0);
  assert.equal(metrics.content_free, true);
  assert.equal(JSON.stringify(metrics).includes("statement"), false);
});

test("metrics flag unverified promotions and compute revocation latency", () => {
  const store = new MemoryStore();
  const unverified = makeCandidate(store, "unverified");
  store.save("self_evolution_governance", unverified.id, {
    ...unverified,
    status: "project_current",
    evaluation_refs: [],
  });
  const revoked = makeCandidate(store, "revoked");
  store.save("self_evolution_governance", revoked.id, {
    ...revoked,
    status: "revoked",
    evaluation_refs: ["sha256:eval"],
    history: [
      { type: "evaluation", at: "2026-11-28T00:00:00.000Z" },
      { type: "feedback.revoked", at: "2026-11-28T01:00:00.000Z" },
    ],
    feedback: [{ status: "revoked", at: "2026-11-28T01:00:00.000Z" }],
  });

  const metrics = buildGovernanceMetrics(store.list("self_evolution_governance") as unknown as GovernanceRecord[]);
  assert.equal(metrics.unverified_promotions, 1);
  assert.equal(metrics.revocation_count, 1);
  assert.equal(metrics.average_revocation_latency_ms, 3_600_000);
});
