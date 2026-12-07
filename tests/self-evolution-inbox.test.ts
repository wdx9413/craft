import assert from "node:assert/strict";
import test from "node:test";
import { buildGovernanceInbox } from "../core/self-evolution-inbox.ts";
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
    contract_id: "contract:inbox",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:inbox",
    evidence_digest: `sha256:${"d".repeat(64)}`,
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

function candidate(store: MemoryStore, project = "project:alpha", scenario = "coding"): GovernanceRecord {
  return accumulateCandidate(store, {
    asset_kind: "rule",
    asset_ref: { kind: "artifact", id: `artifact:${candidate}`, version: 1, digest: "sha256:inbox" },
    content_digest: "sha256:inbox",
    scenario_key: scenario,
    scope_envelope: { visibility: "project", project_ids: [project] },
  });
}

test("inbox splits candidate, current, diagnostic and revoked without bodies", () => {
  const store = new MemoryStore();
  const pending = candidate(store);
  const current = candidate(store, "project:alpha", "current");
  promoteProject(store, { candidate_id: current.id, verdict: verdict(current) });
  const diagnostic = candidate(store, "project:alpha", "diagnostic");
  promoteProject(store, { candidate_id: diagnostic.id, verdict: { ...verdict(diagnostic), verified: false } });
  const degraded = candidate(store, "project:alpha", "degraded");
  promoteProject(store, { candidate_id: degraded.id, verdict: verdict(degraded) });
  feedback(store, {
    candidate_id: degraded.id, asset_ref: degraded.asset_ref, receipt_id: "r", session_id: "s",
    task_id: "t", turn_id: "u", evidence_ref: "e", status: "degraded",
  });
  const revoked = candidate(store, "project:alpha", "revoked");
  feedback(store, {
    candidate_id: revoked.id, asset_ref: revoked.asset_ref, receipt_id: "r2", session_id: "s2",
    task_id: "t2", turn_id: "u2", evidence_ref: "e2", status: "revoked",
  });

  const inbox = buildGovernanceInbox(store.list("self_evolution_governance") as unknown as GovernanceRecord[], {
    project_ids: ["project:alpha"],
  });
  assert.equal(inbox.buckets.candidate.length, 1);
  assert.equal(inbox.buckets.candidate[0]?.id, pending.id);
  assert.equal(inbox.buckets.current.length, 1);
  assert.equal(inbox.buckets.current[0]?.id, current.id);
  assert.equal(inbox.buckets.diagnostic.length, 2);
  assert.equal(inbox.buckets.revoked.length, 1);
  assert.equal(inbox.totals.diagnostic, 2);
  assert.equal(inbox.content_free, true);
  assert.equal(JSON.stringify(inbox).includes("statement"), false);
  assert.equal(JSON.stringify(inbox).includes("本项目约定"), false);
});

test("inbox filters by project, excludes global by default and respects limit", () => {
  const store = new MemoryStore();
  candidate(store, "project:alpha");
  candidate(store, "project:beta");
  const global = accumulateCandidate(store, {
    asset_kind: "fact",
    asset_ref: { kind: "artifact", id: "artifact:global", version: 1, digest: "sha256:global" },
    content_digest: "sha256:global",
    scenario_key: "global",
    scope_envelope: { visibility: "global" },
  });
  const records = store.list("self_evolution_governance") as unknown as GovernanceRecord[];
  const alpha = buildGovernanceInbox(records, { project_ids: ["project:alpha"], limit: 1 });
  assert.equal(alpha.buckets.candidate.length, 1);
  assert.equal((alpha.buckets.candidate[0]?.scope_envelope as { project_ids?: string[] }).project_ids?.[0], "project:alpha");

  const withGlobal = buildGovernanceInbox(records, { project_ids: ["project:alpha"], include_global: true, limit: 10 });
  assert.equal(withGlobal.buckets.candidate.some(item => item.id === global.id), true);
  assert.equal(withGlobal.buckets.candidate.some(item => item.scenario_key === "global"), true);
});

test("inbox entry exposes evidence, version, reuse and verification metadata only", () => {
  const store = new MemoryStore();
  const record = candidate(store);
  promoteProject(store, { candidate_id: record.id, verdict: verdict(record) });
  const inbox = buildGovernanceInbox(store.list("self_evolution_governance") as unknown as GovernanceRecord[], {
    project_ids: ["project:alpha"],
  });
  const entry = inbox.buckets.current[0];
  assert.ok(entry);
  // v1 candidate → v2 promotion history → v3 SIM experience event.
  assert.equal(entry.version, 3);
  assert.equal(entry.promotion_count, 1);
  assert.equal(entry.evaluation_refs.length, 1);
  assert.equal(entry.why_reused.includes("status:project_current"), true);
  assert.equal(entry.why_reused.includes("scenario:coding"), true);
  assert.equal(typeof entry.last_verified_at, "string");
  assert.equal(entry.human_readable, false);
  assert.equal(entry.content_ref, null);
});
