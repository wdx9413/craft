import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clearSelfEvolutionContextCache, createSelfEvolutionToolHandlers, selfEvolutionLookupForContext } from "../core/self-evolution/tools.ts";
import { FileGovernanceStore, globalGovernancePath } from "../core/self-evolution/storage.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { revokeRecord } from "../core/self-evolution/governance.ts";
import { operatorDecision } from "../core/self-evolution/governance.ts";
import type { OperatorDecision } from "../core/self-evolution/governance.ts";
import { assertContentFree, projectGovernanceRecord } from "../core/self-evolution/governance-projection.ts";
import type { GovernanceRecord } from "../core/self-evolution/types.ts";

test("completion: governance revokeRecord defensive branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-completion-revoke-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    assert.throws(() => revokeRecord(store, { id: "", reason: "r" }), /candidate id is required/);
    assert.throws(() => revokeRecord(store, { id: "x", reason: "" }), /revocation reason is required/);
    assert.throws(() => revokeRecord(store, { id: "missing", reason: "gone" }), /content entry not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("completion: storage unified path empty scope id", async () => {
  const { unifiedProjectGovernancePath } = await import("../core/self-evolution/storage.ts");
  const paths = craftPaths("C:/data-root");
  assert.throws(() => unifiedProjectGovernancePath(paths, ""), /canonical project scope id is required/);
});

test("completion: governance projection rejects content and defaults malformed arrays", () => {
  assert.throws(() => assertContentFree({ id: "safe", content: "private" }),
    /content-free projection rejects field: content/);
  const projection = projectGovernanceRecord({
    status: "candidate",
    evaluation_refs: [],
    scenario_key: "general",
    scope_envelope: { visibility: "project" },
    feedback: undefined,
    history: undefined,
  } as unknown as GovernanceRecord);
  assert.deepEqual(projection, {
    reuse_count: 0,
    human_interventions: 0,
    last_feedback_at: null,
    last_verified_at: null,
    unverified_promotion: false,
    reason_labels: ["status:candidate", "scenario:general", "scope:project"],
  });
});

test("completion: tools lookup cache eviction empty digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-completion-cache-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  clearSelfEvolutionContextCache();
  const receipt = selfEvolutionLookupForContext(paths, { project_root: project, scope: { kind: "project", id: "project:alpha" }, scenario_key: "general" });
  assert.equal(receipt.entries.length, 0);
});

test("completion: operatorDecision defensive branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-completion-operator-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    store.create("self_evolution_governance", "op-rec", {
      id: "op-rec", asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:x", version: 1, digest: "sha256:" + "x".repeat(64) },
      content_digest: "sha256:" + "x".repeat(64), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z",
      status: "candidate",
    } as never);
    const first = operatorDecision(store, { id: "op-rec", decision: "rejected" as OperatorDecision, reason: "no", actor: "op", now: "2026-12-01T01:00:00.000Z" });
    assert.equal(first.status, "diagnostic");
    const rev = operatorDecision(store, { id: "op-rec", decision: "revoked" as OperatorDecision, reason: "bye", actor: "op" });
    assert.equal(rev.status, "revoked");
    assert.throws(() => operatorDecision(store, { id: "op-rec", decision: "confirmed" as OperatorDecision }), /revoked/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("completion: activation/global/tools coverage branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-completion-act-global-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const { activateGlobal, rollbackActivation } = await import("../core/self-evolution/activation.ts");
  try {
    const store = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    const rec = store.create("self_evolution_governance", "g-rec", {
      id: "g-rec", asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:g", version: 1, digest: "sha256:" + "g".repeat(64) },
      content_digest: "sha256:" + "g".repeat(64), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_current", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z",
    } as never);
    assert.throws(() => rollbackActivation(store, {} as never), /no current activation pointer/);
    activateGlobal(store, rec as never, "approval1");
    const second = activateGlobal(store, rec as never, "approval2");
    assert.equal(second.generation, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
