import assert from "node:assert/strict";
import test from "node:test";
import { accumulateCandidate, promoteProject, search } from "../core/self-evolution/governance.ts";
import { confirmWorldEntity, linkWorldEntities, registerWorldEntity, revokeWorldEntity, revokeWorldRelation } from "../core/self-evolution/world-model.ts";
import type { EvaluationVerdict, GovernanceRecord, JsonObject } from "../core/self-evolution/types.ts";

class MemoryStore {
  private readonly rows = new Map<string, JsonObject>();
  find(kind: string, id: string): JsonObject | null { return this.rows.get(`${kind}:${id}`) ?? null; }
  create(kind: string, id: string, value: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...value, id };
    this.rows.set(key, row);
    return row;
  }
  save(kind: string, id: string, value: JsonObject): JsonObject { this.rows.set(`${kind}:${id}`, { ...value, id }); return this.rows.get(`${kind}:${id}`)!; }
  list(kind: string, limit: number, predicate?: (entry: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()].filter(([key]) => key.startsWith(`${kind}:`)).map(([, value]) => value)
      .filter(value => !predicate || predicate(value)).slice(0, limit);
  }
}

function verdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1", candidate_id: record.id, candidate_digest: record.content_digest,
    candidate_version: record.version, contract_id: "contract:world", contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval", verified: true, report_passed: true, evidence_ref: "report:world",
    evidence_digest: `sha256:${"e".repeat(64)}`, evaluated_at: "2026-12-05T00:00:00.000Z",
    evaluator_session_id: "evaluator", evaluator_task_id: "evaluator-task", source_session_id: "source",
    source_task_id: "source-task", held_out: false, scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

const scope = { visibility: "project" as const, project_ids: ["project:alpha"] };

test("search excludes records whose referenced World entity is revoked", () => {
  const store = new MemoryStore();
  const entity = registerWorldEntity(store as never, { kind: "system", name: "Orders", scope_envelope: scope });
  confirmWorldEntity(store as never, entity.id, ["evidence:1"], true);
  const candidate = accumulateCandidate(store as never, {
    asset_kind: "fact", asset_ref: { kind: "artifact", id: "artifact:world", version: 1, digest: "sha256:world" },
    content_digest: "sha256:world", scenario_key: "coding", scope_envelope: scope, world_entity_refs: [entity.id],
  });
  promoteProject(store as never, { candidate_id: candidate.id, verdict: verdict(candidate) });
  assert.equal(search(store as never, { scope_envelope: scope, scenario_key: "coding" }).entries.length, 1);
  revokeWorldEntity(store as never, entity.id, ["evidence:2"], "retired");
  assert.equal(search(store as never, { scope_envelope: scope, scenario_key: "coding" }).entries.length, 0);
});

test("search excludes records whose referenced World relation is revoked", () => {
  const store = new MemoryStore();
  const left = registerWorldEntity(store as never, { kind: "system", name: "Orders", scope_envelope: scope });
  const right = registerWorldEntity(store as never, { kind: "system", name: "Billing", scope_envelope: scope });
  confirmWorldEntity(store as never, left.id, ["evidence:1"], true);
  confirmWorldEntity(store as never, right.id, ["evidence:1"], true);
  const relation = linkWorldEntities(store as never, { from: left.id, to: right.id, kind: "uses", scope_envelope: scope, evidence_refs: ["evidence:1"] });
  const candidate = accumulateCandidate(store as never, {
    asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:relation", version: 1, digest: "sha256:relation" },
    content_digest: "sha256:relation", scenario_key: "coding", scope_envelope: scope, world_relation_refs: [relation.id],
  });
  promoteProject(store as never, { candidate_id: candidate.id, verdict: verdict(candidate) });
  assert.equal(search(store as never, { scope_envelope: scope, scenario_key: "coding" }).entries.length, 1);
  revokeWorldRelation(store as never, relation.id, ["evidence:2"], "retired");
  assert.equal(search(store as never, { scope_envelope: scope, scenario_key: "coding" }).entries.length, 0);
});
