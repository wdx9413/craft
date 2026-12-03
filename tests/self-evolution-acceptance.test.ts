import assert from "node:assert/strict";
import test from "node:test";
import { buildAcceptanceReport } from "../core/self-evolution-acceptance.ts";
import { accumulateCandidate, feedback, promoteProject } from "../core/self-evolution/governance.ts";
import type { AcceptanceTask } from "../core/self-evolution-acceptance.ts";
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
    contract_id: "contract:acceptance",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:acceptance",
    evidence_digest: `sha256:${"1".repeat(64)}`,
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

function seeded(store: MemoryStore): GovernanceRecord[] {
  return ["convention", "pitfall", "decision"].map((scenario, index) => {
    const record = accumulateCandidate(store, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: `artifact:${scenario}`, version: 1, digest: `sha256:${scenario}` },
      content_digest: `sha256:${scenario}`,
      scenario_key: scenario,
      scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    });
    promoteProject(store, { candidate_id: record.id, verdict: verdict(record) });
    void index;
    return record;
  });
}

function tasks(hosts: readonly ("codex" | "orca")[]): AcceptanceTask[] {
  return Array.from({ length: 10 }, (_, index) => ({
    id: `task-${index}`,
    host: hosts[index % hosts.length]!,
    project_id: "project:alpha",
    scenario_key: index % 2 ? "convention" : "pitfall",
    outcome: "passed" as const,
  }));
}

test("acceptance report passes only when every first-slice gate has evidence", () => {
  const store = new MemoryStore();
  seeded(store);
  const records = store.list("self_evolution_governance") as unknown as GovernanceRecord[];
  const report = buildAcceptanceReport({
    tasks: tasks(["codex", "orca"]),
    records,
    rejected_candidates: 1,
    revoked_assets: 1,
    injection_latencies_ms: [800, 900, 1000, 1100, 1200],
  });
  assert.equal(report.passed, true);
  assert.equal(report.checks.every(check => check.passed), true);
  assert.equal(report.content_free, true);
  assert.equal(report.evidence_source, "supplied-records");
  assert.equal(report.human_interventions, 0);
  assert.equal(JSON.stringify(report).includes("statement"), false);
});

test("acceptance report fails closed on missing tasks, hosts, assets, rejection, revocation or latency", () => {
  const store = new MemoryStore();
  const report = buildAcceptanceReport({
    tasks: tasks(["codex"]).slice(0, 3),
    records: store.list("self_evolution_governance") as unknown as GovernanceRecord[],
    rejected_candidates: 0,
    revoked_assets: 0,
    injection_latencies_ms: [],
  });
  assert.equal(report.passed, false);
  const failed = new Set(report.checks.filter(check => !check.passed).map(check => check.key));
  assert.equal(failed.has("real_tasks"), true);
  assert.equal(failed.has("two_hosts"), true);
  assert.equal(failed.has("three_assets"), true);
  assert.equal(failed.has("rejected_candidate"), true);
  assert.equal(failed.has("revoked_asset"), true);
  assert.equal(failed.has("warm_p95"), true);
});

test("acceptance report excludes unverified promotions and counts revoked assets", () => {
  const store = new MemoryStore();
  const [first] = seeded(store);
  store.save("self_evolution_governance", first.id, {
    ...first,
    status: "project_current",
    evaluation_refs: [],
  });
  const report = buildAcceptanceReport({
    tasks: tasks(["codex", "orca"]),
    records: store.list("self_evolution_governance") as unknown as GovernanceRecord[],
    rejected_candidates: 1,
    revoked_assets: 1,
    injection_latencies_ms: [1000],
  });
  assert.equal(report.checks.find(check => check.key === "unverified_promotions")?.passed, false);
});
