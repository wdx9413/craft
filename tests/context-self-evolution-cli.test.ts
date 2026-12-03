import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { runSelfEvolutionCli } from "../bin/craft-self-evolution.ts";

class MemoryStore {
  private readonly rows = new Map<string, JsonObject>();
  find(kind: string, id: string): JsonObject | null { return this.rows.get(`${kind}:${id}`) ?? null; }
  create(kind: string, id: string, value: JsonObject): JsonObject {
    const row = { ...value, id };
    this.rows.set(`${kind}:${id}`, row);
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

const verdict = {
  verified: true,
  evidence_ref: "cli-run",
  verifier: "craft-eval",
  gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
};

test("CLI runs accumulate, promote, search and feedback as one plugin-facing sequence", async () => {
  const store = new MemoryStore();
  const accumulated = await runSelfEvolutionCli(store as never, ["accumulate", JSON.stringify({
    statement: "CLI guidance", scenario_key: "dev_standard", domain: "knowledge", project_scope_id: "repo-1",
  })]);
  const promoted = await runSelfEvolutionCli(store as never, ["promote", JSON.stringify({ id: accumulated.id, verdict })]);
  assert.equal(promoted.status, "current");

  const searched = await runSelfEvolutionCli(store as never, ["search", JSON.stringify({
    project_scope_id: "repo-1", scenario_key: "dev_standard",
  })]);
  assert.equal((searched.entries as JsonObject[]).length, 1);

  const feedback = await runSelfEvolutionCli(store as never, ["feedback", JSON.stringify({
    id: accumulated.id, status: "confirmed", reason: "cli worked",
  })]);
  assert.equal((feedback.feedback as JsonObject[]).length, 1);
});

test("CLI accepts file payloads and rejects malformed input", async () => {
  const store = new MemoryStore();
  const dir = mkdtempSync(join(tmpdir(), "craft-self-evolution-"));
  const file = join(dir, "payload.json");
  writeFileSync(file, JSON.stringify({ statement: "from file", project_scope_id: "repo-2" }));
  const accumulated = await runSelfEvolutionCli(store as never, ["accumulate", `@${file}`]);
  assert.equal(accumulated.status, "candidate");

  await assert.rejects(() => runSelfEvolutionCli(store as never, [],), /operation must be/u);
  await assert.rejects(() => runSelfEvolutionCli(store as never, ["accumulate"]), /payload is required/u);
  await assert.rejects(() => runSelfEvolutionCli(store as never, ["accumulate", "[]"]), /payload must be a JSON object/u);
});
