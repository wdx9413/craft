import assert from "node:assert/strict";
import test from "node:test";
import { accumulateCandidate, feedback, hasCompleteSim, promoteProject, search } from "../core/self-evolution/governance.ts";
import type { EvaluationVerdict, GovernanceRecord, JsonObject } from "../core/self-evolution/types.ts";

class MemoryStore {
  private readonly rows = new Map<string, JsonObject>();
  find(kind: string, id: string): JsonObject | null { return this.rows.get(`${kind}:${id}`) ?? null; }
  create(kind: string, id: string, value: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...value, id, version: 1 };
    this.rows.set(key, row);
    return row;
  }
  save(kind: string, id: string, value: JsonObject): JsonObject { this.rows.set(`${kind}:${id}`, { ...value, id }); return this.rows.get(`${kind}:${id}`)!; }
  list(kind: string, limit: number, predicate?: (entry: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()].filter(([key]) => key.startsWith(`${kind}:`)).map(([, value]) => value).filter(value => !predicate || predicate(value)).slice(0, limit);
  }
}

function verdictFor(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:sim",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:sim",
    evidence_digest: `sha256:${"b".repeat(64)}`,
    evaluated_at: "2026-11-28T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

function seed(store: MemoryStore): GovernanceRecord {
  return accumulateCandidate(store as never, {
    asset_kind: "fact",
    asset_ref: { kind: "artifact", id: "artifact:sim", version: 1, digest: "sha256:abc" },
    content_digest: "sha256:abc",
    scenario_key: "coding",
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
  });
}

test("promotion appends SIM experience with rationale, expected effect and evaluation context", () => {
  const store = new MemoryStore();
  const candidate = seed(store);
  const promoted = promoteProject(store as never, { candidate_id: candidate.id, verdict: verdictFor(candidate) }).record;
  const sim = (promoted.history as JsonObject[]).filter(item => item.type === "sim.experience");
  assert.equal(sim.length, 1);
  assert.match(String(sim[0]!.rationale), /verdict passed/u);
  assert.match(String(sim[0]!.expected_effect), /reuse/u);
  assert.equal(sim[0]!.observed_effect, null);
  const context = sim[0]!.evaluation_context as JsonObject;
  assert.equal(context.verifier, "craft-eval");
  assert.equal(context.scenario_key, "coding");
});

test("feedback appends SIM observed effect without changing governance status semantics", () => {
  const store = new MemoryStore();
  const candidate = seed(store);
  const promoted = promoteProject(store as never, { candidate_id: candidate.id, verdict: verdictFor(candidate) }).record;
  const next = feedback(store as never, {
    candidate_id: promoted.id,
    asset_ref: promoted.asset_ref,
    receipt_id: "receipt:sim",
    session_id: "session-1",
    task_id: "task-1",
    turn_id: "turn-1",
    evidence_ref: "evidence:sim",
    status: "confirmed",
    reason: "worked in a later task",
  });
  const simFeedback = (next.feedback as JsonObject[]).filter(item => item.type === "sim.feedback");
  assert.equal(simFeedback.length, 1);
  assert.equal(simFeedback[0]!.observed_effect, "confirmed");
  assert.equal(simFeedback[0]!.status, "confirmed");
});

test("older records without SIM remain readable", () => {
  const store = new MemoryStore();
  const candidate = seed(store);
  assert.equal((candidate.history as JsonObject[]).some(item => String(item.type).startsWith("sim.")), false);
});

test("new promotions carry a complete SIM while legacy routeable records remain readable", () => {
  const store = new MemoryStore();
  const candidate = seed(store);
  const promoted = promoteProject(store as never, { candidate_id: candidate.id, verdict: verdictFor(candidate) }).record;
  assert.equal(hasCompleteSim(promoted), true);
  const legacy = { ...promoted, history: (promoted.history as JsonObject[]).filter(item => !String(item.type).startsWith("sim.")) };
  store.save("self_evolution_governance", promoted.id, legacy as unknown as JsonObject);
  assert.equal(hasCompleteSim(legacy as unknown as GovernanceRecord), false);
  // Legacy records stay readable during the grace period; the gap is reported,
  // not silently converted into a hard recall failure.
  assert.equal(search(store as never, { scope_envelope: promoted.scope_envelope, scenario_key: "coding" }).entries.length, 1);
});
