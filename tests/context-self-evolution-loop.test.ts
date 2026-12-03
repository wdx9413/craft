import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../core/infrastructure/store.ts";
import {
  selfEvolutionAccumulate,
  selfEvolutionFeedback,
  selfEvolutionPromote,
  selfEvolutionSearch,
} from "../core/context-self-evolution-loop.ts";

class MemoryStore {
  private readonly rows = new Map<string, JsonObject>();

  find(kind: string, id: string): JsonObject | null {
    return this.rows.get(`${kind}:${id}`) ?? null;
  }

  create(kind: string, id: string, value: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...value, id, version: 1 };
    this.rows.set(key, row);
    return row;
  }

  save(kind: string, id: string, value: JsonObject): JsonObject {
    const row = { ...value, id };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }

  list(kind: string, limit: number, predicate?: (entry: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .filter((value) => !predicate || predicate(value))
      .slice(0, limit);
  }
}

const passingVerdict = {
  verified: true,
  evidence_ref: "run-1",
  verifier: "craft-eval",
  gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
};

const accumulateArgs = {
  statement: "本项目约定使用 pnpm",
  scenario_key: "dev_standard",
  domain: "knowledge",
  project_scope_id: "project:repo-1",
  source_refs: [{ kind: "turn", id: "turn-1" }],
};

test("accumulate is idempotent and never stores the statement body", () => {
  const store = new MemoryStore();
  const first = selfEvolutionAccumulate(store as never, accumulateArgs);
  const second = selfEvolutionAccumulate(store as never, accumulateArgs);

  assert.equal(first.id, second.id);
  assert.equal(first.status, "candidate");
  assert.ok(first.statement_digest);
  assert.equal(JSON.stringify(first).includes("pnpm"), false);
});

test("accumulate falls back to general knowledge and derives scope from project root", () => {
  const store = new MemoryStore();
  const entry = selfEvolutionAccumulate(store as never, { statement: "some guidance", project_root: "/repo" });

  assert.equal(entry.scenario_key, "general");
  assert.equal(entry.domain, "knowledge");
  assert.ok(entry.project_scope_id);
});

test("accumulate rejects missing statement or scope", () => {
  const store = new MemoryStore();
  assert.throws(() => selfEvolutionAccumulate(store as never, { project_scope_id: "project:repo-1" }), /statement and project scope/u);
  assert.throws(() => selfEvolutionAccumulate(store as never, { statement: "x" }), /statement and project scope/u);
});

test("promote requires a complete verdict and promotes only when gates pass", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);

  const promoted = selfEvolutionPromote(store as never, { id: candidate.id, verdict: passingVerdict });
  assert.equal(promoted.status, "current");
  assert.equal(store.find("self_evolution_content", String(candidate.id))?.status, "current");

  const failed = selfEvolutionPromote(store as never, {
    id: candidate.id,
    verdict: { ...passingVerdict, verified: false, evidence_ref: "run-2" },
  });
  assert.equal(failed.status, "diagnostic");
});

test("promote rejects missing verdict, missing candidate and missing id", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  assert.throws(() => selfEvolutionPromote(store as never, { id: candidate.id }), /verdict is required/u);
  assert.throws(() => selfEvolutionPromote(store as never, { id: "missing", verdict: passingVerdict }), /candidate not found/u);
  assert.throws(() => selfEvolutionPromote(store as never, { verdict: passingVerdict }), /id is required/u);
});

test("promote is idempotent for the same evidence and rejects incomplete gates", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  const first = selfEvolutionPromote(store as never, { id: candidate.id, verdict: passingVerdict });
  const again = selfEvolutionPromote(store as never, { id: candidate.id, verdict: passingVerdict });
  assert.equal(first.id, again.id);

  const missingGates = selfEvolutionPromote(store as never, {
    id: candidate.id,
    verdict: { verified: true, evidence_ref: "run-3", verifier: "craft-eval" },
  });
  assert.equal(missingGates.status, "diagnostic");
});

test("search returns current entries for exact scope and scenario only", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  selfEvolutionPromote(store as never, { id: candidate.id, verdict: passingVerdict });

  const hit = selfEvolutionSearch(store as never, { project_scope_id: "repo-1", scenario_key: "dev_standard" });
  assert.equal(hit.entries.length, 1);
  assert.equal(hit.receipt.entries[0]?.id, candidate.id);
  assert.equal(JSON.stringify(hit.receipt).includes("pnpm"), false);

  assert.equal(selfEvolutionSearch(store as never, { project_scope_id: "repo-2", scenario_key: "dev_standard" }).entries.length, 0);
  assert.equal(selfEvolutionSearch(store as never, { project_scope_id: "repo-1", scenario_key: "other" }).entries.length, 0);
  assert.equal(selfEvolutionSearch(store as never, { project_scope_id: "repo-1" }).entries.length, 0);
  assert.equal(selfEvolutionSearch(store as never, { project_scope_id: "repo-1", scenario_key: "dev_standard", limit: 0 }).entries.length, 0);
});

test("feedback keeps confirmed current, removes degraded and revoked from reuse", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  selfEvolutionPromote(store as never, { id: candidate.id, verdict: passingVerdict });

  const confirmed = selfEvolutionFeedback(store as never, { id: candidate.id, status: "confirmed", reason: "worked" });
  assert.equal(confirmed.status, "current");

  selfEvolutionFeedback(store as never, { id: candidate.id, status: "degraded", reason: "stale" });
  assert.equal(selfEvolutionSearch(store as never, { project_scope_id: "repo-1", scenario_key: "dev_standard" }).entries.length, 0);

  selfEvolutionFeedback(store as never, { id: candidate.id, status: "revoked", reason: "bad" });
  assert.equal(store.find("self_evolution_content", String(candidate.id))?.status, "revoked");
});

test("feedback rejects invalid status and unknown id", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  assert.throws(() => selfEvolutionFeedback(store as never, { id: candidate.id, status: "unknown" }), /valid status/u);
  assert.throws(() => selfEvolutionFeedback(store as never, { id: "missing", status: "confirmed" }), /not found/u);
});

test("promote accepts explicit external verifiers and handles malformed promotion metadata", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  const external = selfEvolutionPromote(store as never, {
    id: candidate.id,
    verdict: { ...passingVerdict, verifier: "external:held-out", evidence_ref: "" },
  });
  assert.equal(external.status, "diagnostic");
  assert.equal(external.id.endsWith(":invalid"), true);

  store.save("self_evolution_content", String(candidate.id), { ...candidate, history: "bad", feedback: null });
  const promoted = selfEvolutionPromote(store as never, {
    id: candidate.id,
    verdict: { ...passingVerdict, evidence_ref: "run-external", verifier: "external:held-out" },
  });
  assert.equal(promoted.status, "current");
});

test("search tolerates entries with missing receipt metadata", () => {
  const store = new MemoryStore();
  store.save("self_evolution_content", "entry", {
    id: "entry",
    status: "current",
    project_scope_id: "repo-1",
    scenario_key: "dev_standard",
  });
  const result = selfEvolutionSearch(store as never, { project_scope_id: "repo-1", scenario_key: "dev_standard" });
  assert.deepEqual(result.receipt.entries[0], {
    id: "entry",
    digest: "",
    domain: "",
    scenario_key: "dev_standard",
    status: "current",
  });
});

test("confirmed feedback preserves a non-current status without errors", () => {
  const store = new MemoryStore();
  const candidate = selfEvolutionAccumulate(store as never, accumulateArgs);
  const result = selfEvolutionFeedback(store as never, { id: candidate.id, status: "confirmed", reason: "notified" });
  assert.equal(result.status, "candidate");
  assert.equal((result.feedback as JsonObject[]).length, 1);
});

test("search and feedback normalize malformed stored arrays and fields", () => {
  const store = new MemoryStore();
  store.save("self_evolution_content", "entry-malformed", {
    id: "entry-malformed",
    status: "current",
    project_scope_id: "repo-1",
    scenario_key: "dev_standard",
    domain: undefined,
    statement_digest: undefined,
    feedback: "bad",
  });
  const result = selfEvolutionSearch(store as never, { project_scope_id: "repo-1", scenario_key: "dev_standard" });
  assert.equal(result.receipt.entries[0]?.scenario_key, "dev_standard");

  const feedback = selfEvolutionFeedback(store as never, { id: "entry-malformed", status: "confirmed", reason: "ok" });
  assert.equal((feedback.feedback as JsonObject[]).length, 1);
});
