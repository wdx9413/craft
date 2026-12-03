import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CraftPaths } from "craft-common-store-local/paths";
import type { GovernanceRecord, JsonObject, ScopeEnvelope, SelfEvolutionStore } from "../core/self-evolution/types.ts";
import { qualifyGlobalCandidate } from "../core/self-evolution/global.ts";
import { search } from "../core/self-evolution/governance.ts";
import { revokeNote } from "../core/self-evolution/notes-subject.ts";
import { listScenarios } from "../core/self-evolution/scenario.ts";
import { FileGovernanceStore, cleanupFailedWrite, globalGovernancePath, governancePathForScope, migrateLegacyGovernance, projectGovernancePath, setPrivatePermissions } from "../core/self-evolution/storage.ts";
import { getWorldEntity } from "../core/self-evolution/world-model.ts";

class RawStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();
  find(kind: string, id: string): JsonObject | null { return this.rows.get(`${kind}:${id}`) ?? null; }
  create(kind: string, id: string, payload: JsonObject): JsonObject { const row = { ...payload, id }; this.rows.set(`${kind}:${id}`, row); return row; }
  save(kind: string, id: string, payload: JsonObject): JsonObject { const row = { ...payload, id }; this.rows.set(`${kind}:${id}`, row); return row; }
  list(kind: string, limit = 1000, predicate?: (row: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()].filter(([key]) => key.startsWith(`${kind}:`)).map(([, row]) => row).filter(row => !predicate || predicate(row)).slice(0, limit);
  }
}

const projectScope: ScopeEnvelope = { visibility: "project", project_ids: ["project:alpha"] };

function projectRecord(project: string): GovernanceRecord {
  return {
    id: `record:${project}`,
    asset_kind: "procedure",
    asset_ref: { kind: "procedure", id: `asset:${project}`, version: 1, digest: `sha256:${project}` },
    content_digest: `sha256:${"d".repeat(64)}`,
    scenario_key: "branch",
    domain: "experience",
    scope_envelope: { visibility: "project", project_ids: [project] },
    status: "project_confirmed",
    version: 1,
    source_refs: [{ session_id: `source-${project}`, task_id: `task-${project}` }],
    evidence_refs: undefined as unknown as string[],
    evaluation_refs: [],
    promotion_refs: [],
    history: [],
    feedback: [
      { status: "confirmed", session_id: `s1-${project}`, task_id: `t1-${project}` },
      { status: "confirmed", session_id: `s2-${project}`, task_id: `t2-${project}` },
    ],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function heldOut(): JsonObject {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: "project:alpha",
    candidate_digest: `sha256:${"d".repeat(64)}`,
    candidate_version: 1,
    contract_id: "contract:branch",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:held-out",
    evidence_digest: `sha256:${"e".repeat(64)}`,
    evaluated_at: "2026-11-28T00:00:00.000Z",
    evaluator_session_id: "eval-session",
    evaluator_task_id: "eval-task",
    source_session_id: "held-out-source",
    source_task_id: "held-out-task",
    held_out: true,
    scope_envelope: { visibility: "global" },
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

test("global qualification covers missing project ids and missing evidence refs", () => {
  const store = new RawStore();
  store.create("self_evolution_governance", "no-project-ids", {
    ...projectRecord("project:alpha"),
    id: "no-project-ids",
    scope_envelope: { visibility: "project" },
  });
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: `sha256:${"d".repeat(64)}`, matched_pairs: 3, held_out: heldOut() as never, approval_ref: "a" }), /at least 3/u);

  for (const project of ["project:alpha", "project:beta", "project:gamma"]) {
    store.create("self_evolution_governance", project, projectRecord(project) as unknown as Record<string, unknown>);
  }
  const result = qualifyGlobalCandidate(store, { content_digest: `sha256:${"d".repeat(64)}`, matched_pairs: 3, held_out: heldOut() as never, approval_ref: "approval:branch" });
  assert.equal(result.record.status, "global_candidate");
  assert.deepEqual(result.record.evidence_refs, [`sha256:${"e".repeat(64)}`]);
});

test("search and notes cover limit and missing version fallbacks", () => {
  const store = new RawStore();
  for (const id of ["a", "b"]) {
    store.create("self_evolution_governance", id, {
      id, asset_kind: "fact", asset_ref: { kind: "fact", id, version: 1, digest: `sha256:${id}` },
      content_digest: `sha256:${id}`, scenario_key: "branch", domain: "knowledge", scope_envelope: projectScope,
      status: "project_current", version: 1, source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    });
  }
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "branch", limit: 1 }).entries.length, 1);
  store.create("self_evolution_note", "note:raw", {
    subject_type: "page", subject_ref: "page:raw", scope_envelope: projectScope, text: "raw", source_refs: [], status: "observed",
  });
  assert.equal(revokeNote(store, "note:raw").version, 2);
});

test("scenario and world entity readers default missing versions", () => {
  const store = new RawStore();
  store.create("self_evolution_scenario", "scenario:raw", {
    key: "raw", domain_hint: "knowledge", selectors: { asset_kind: ["fact"] }, applies_when: "when", excludes: "not",
    reuse_form: "guideline", verification: "shadow", status: "candidate", scope_envelope: projectScope,
  });
  assert.equal(listScenarios(store, projectScope)[0]?.version, 1);
  store.create("self_evolution_world_entity", "system:raw", {
    kind: "system", name: "raw", scope_envelope: projectScope, status: "observed", aliases: [], attributes: {},
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(getWorldEntity(store, "system:raw")?.version, 1);
});

test("storage covers status, scope-kind and legacy id fallbacks", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-storage-branches-"));
  try {
    const paths = { root: join(root, "data") } as CraftPaths;
    const projectRoot = join(root, "project");
    await mkdir(projectRoot);
    const file = projectGovernancePath(paths, projectRoot);
    const store = new FileGovernanceStore({ filePath: file });
    store.create("self_evolution_governance", "no-status", { asset_kind: "fact" });
    assert.equal((store.status().by_status as JsonObject).unknown, 1);
    assert.equal(governancePathForScope(paths, { kind: "global" }), globalGovernancePath(paths));
    assert.match(governancePathForScope(paths, { scope_kind: "device" }, projectRoot), /governance\.json$/u);
    const parentFile = join(root, "parent-file");
    writeFileSync(parentFile, "x", "utf8");
    const nestedStore = new FileGovernanceStore({ filePath: join(parentFile, "nested", "governance.json") });
    assert.throws(() => nestedStore.save("self_evolution_governance", "x", { status: "candidate" }), /ENOTDIR|EEXIST|regular/u);

    const legacy = join(root, "legacy.json");
    await writeFile(legacy, JSON.stringify({
      "self_evolution_content:fallback-id": { domain: "notes", status: "candidate" },
      "self_evolution_content:memory-fallback": { asset_kind: "preference", domain: "other", status: "candidate" },
      "self_evolution_content:memory-only": { domain: "memory", status: "candidate" },
      "self_evolution_content:experience-fallback": { asset_kind: "procedure", domain: "other", status: "candidate" },
      "self_evolution_content:note-fallback": { asset_kind: "note", domain: "other", status: "candidate" },
      "self_evolution_content:knowledge-fallback": { asset_kind: "fact", domain: "other", status: "candidate" },
      "self_evolution_content:": { domain: "notes", status: "candidate" },
      "self_evolution_content:one": { id: "duplicate", status: "candidate" },
      "self_evolution_content:two": { id: "duplicate", status: "candidate" },
    }), "utf8");
    const target = join(root, "target", "governance.json");
    const report = migrateLegacyGovernance({ legacyPath: legacy, targetPath: target });
    assert.equal(report.imported, 7);
    assert.equal(report.skipped, 2);
    assert.deepEqual(migrateLegacyGovernance({ targetPath: target }).source, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("atomic write cleanup and POSIX permissions handle injected failures", () => {
  let removed = false;
  cleanupFailedWrite(null, "temp", { close: () => { throw new Error("closed"); }, remove: () => { throw new Error("removed"); } });
  cleanupFailedWrite(7, "temp", { close: () => { throw new Error("closed"); }, remove: () => { removed = true; } });
  assert.equal(removed, true);
  let chmodded = false;
  setPrivatePermissions("target", "linux", () => { chmodded = true; });
  assert.equal(chmodded, true);
  setPrivatePermissions("target", "win32", () => { throw new Error("must not run"); });
});
