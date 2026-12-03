import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CraftPaths } from "craft-common-store-local/paths";
import type { GovernanceRecord, JsonObject, ScopeEnvelope, SelfEvolutionStore } from "../core/self-evolution/types.ts";
import { feedbackGlobal, globalRollbackRef, promoteGlobalCurrent, qualifyGlobalCandidate, resolveGlobalRollback, restoreGlobalRollback, startGlobalCanary } from "../core/self-evolution/global.ts";
import { confirmWorldEntity, linkWorldEntities, listWorldEntities, listWorldRelations, registerWorldEntity, resolveWorldEntity, restoreWorldRelation, revokeWorldEntity, revokeWorldRelation, rollbackWorldEntity } from "../core/self-evolution/world-model.ts";
import { activateScenario, ensureBuiltinScenarios, listScenarios, registerScenario } from "../core/self-evolution/scenario.ts";
import { FileGovernanceStore, globalGovernancePath, projectGovernancePath } from "../core/self-evolution/storage.ts";

class MemoryStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();

  find(kind: string, id: string, version?: number): JsonObject | null {
    const row = this.rows.get(`${kind}:${id}`);
    if (!row || version !== undefined && Number(row.version) !== version) return null;
    return row;
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...payload, id, version: Number(payload.version ?? 1) };
    this.rows.set(key, row);
    return row;
  }

  save(kind: string, id: string, payload: JsonObject, version?: number): JsonObject {
    const key = `${kind}:${id}`;
    const current = this.rows.get(key);
    const row = { ...payload, id, version: Number(version ?? payload.version ?? current?.version ?? 1) };
    this.rows.set(key, row);
    return row;
  }

  list(kind: string, limit = 1000, predicate?: (record: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .filter(value => !predicate || predicate(value))
      .slice(0, limit);
  }

  seed(kind: string, id: string, payload: JsonObject): void {
    this.rows.set(`${kind}:${id}`, { ...payload, id });
  }
}

const projectScope: ScopeEnvelope = { visibility: "project", project_ids: ["project:alpha"] };

function record(id: string, overrides: Partial<GovernanceRecord> = {}): GovernanceRecord {
  return {
    id,
    asset_kind: "procedure",
    asset_ref: { kind: "procedure", id: `asset:${id}`, version: 1, digest: `sha256:${id}` },
    content_digest: `sha256:${id}`,
    scenario_key: "coding",
    domain: "experience",
    scope_envelope: projectScope,
    status: "project_current",
    version: 1,
    source_refs: [],
    evidence_refs: [],
    evaluation_refs: [],
    promotion_refs: [],
    history: [],
    feedback: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function verdictFor(value: GovernanceRecord): JsonObject {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: value.id,
    candidate_digest: value.content_digest,
    candidate_version: value.version,
    contract_id: "contract:test",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:global",
    evidence_digest: `sha256:${"c".repeat(64)}`,
    evaluated_at: "2026-11-28T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: true,
    scope_envelope: { visibility: "global", project_ids: ["project:alpha"] },
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

test("global degradation preserves a rollback reference and review state", () => {
  const store = new MemoryStore();
  const globalRecord = record("global:current", {
    scope_envelope: { visibility: "global", project_ids: ["project:alpha"] },
    status: "global_current",
    version: 4,
  });
  store.create("self_evolution_governance", globalRecord.id, globalRecord as unknown as JsonObject);
  const degraded = feedbackGlobal(store, {
    candidate_id: globalRecord.id,
    status: "degraded",
    receipt_id: "receipt:1",
    session_id: "session:1",
    task_id: "task:1",
    turn_id: "turn:1",
    evidence_ref: "evidence:1",
    now: "2026-11-28T00:00:00.000Z",
  });
  assert.equal(degraded.status, "degraded");
  assert.equal(globalRollbackRef(degraded), "global:current@v4");
  assert.equal(resolveGlobalRollback(store, degraded)?.status, "global_current");
  assert.equal(resolveGlobalRollback(store, degraded)?.version, 4);
  assert.equal(degraded.review_required, true);
  assert.equal(degraded.review_status, "required");
  assert.equal(degraded.history.some(event => event.type === "feedback.degraded"), true);
  assert.equal(degraded.feedback.at(-1)?.review_required, true);
  const restored = restoreGlobalRollback(store, degraded);
  assert.equal(restored.status, "global_current");
  assert.equal(restored.review_status, "resolved");
  assert.equal(restored.history.at(-1)?.type, "global_rollback");
});

test("global canary degradation without a current version has no rollback pointer", () => {
  const store = new MemoryStore();
  const candidate = record("global:canary", {
    scope_envelope: { visibility: "global", project_ids: ["project:alpha"] },
    status: "global_canary",
  });
  store.create("self_evolution_governance", candidate.id, candidate as unknown as JsonObject);
  const revoked = feedbackGlobal(store, {
    candidate_id: candidate.id,
    status: "revoked",
    receipt_id: "receipt:2",
    session_id: "session:2",
    task_id: "task:2",
    turn_id: "turn:2",
    evidence_ref: "evidence:2",
  });
  assert.equal(globalRollbackRef(revoked), null);
  assert.equal(revoked.status, "revoked");
  assert.throws(() => restoreGlobalRollback(store, revoked), /no audited/u);
});

test("instance_of only connects an ApplicationInstance to an Application", () => {
  const store = new MemoryStore();
  const application = registerWorldEntity(store, { kind: "application", name: "Chrome", scope_envelope: projectScope });
  const device = registerWorldEntity(store, { kind: "device", name: "laptop", scope_envelope: projectScope });
  const runtime = registerWorldEntity(store, { kind: "device_runtime", name: "Windows", scope_envelope: projectScope, attributes: { device_id: device.id } });
  const instance = registerWorldEntity(store, { kind: "application_instance", name: "Chrome Profile A", scope_envelope: projectScope,
    attributes: { application_id: application.id, runtime_id: runtime.id } });
  const relation = linkWorldEntities(store, { from: instance.id, to: application.id, kind: "instance_of", scope_envelope: projectScope });
  assert.equal(relation.kind, "instance_of");
  assert.equal(linkWorldEntities(store, { from: instance.id, to: application.id, kind: "instance_of", scope_envelope: projectScope }).id, relation.id);
  assert.equal(listWorldRelations(store, instance.id).length, 1);
  assert.equal(listWorldRelations(store, application.id).length, 1);
  assert.equal(listWorldRelations(store).length, 1);
  assert.throws(() => revokeWorldRelation(store, "missing", ["evidence:1"], "stale"), /not found/u);
  assert.throws(() => revokeWorldRelation(store, relation.id, [], "stale"), /evidence/u);
  const revokedRelation = revokeWorldRelation(store, relation.id, ["evidence:relation"], "stale");
  assert.equal(revokedRelation.status, "revoked");
  assert.equal(listWorldRelations(store).length, 0);
  assert.equal(listWorldRelations(store, instance.id, true).length, 1);
  assert.equal(revokeWorldRelation(store, relation.id, ["evidence:relation"], "stale").version, revokedRelation.version);
  assert.throws(() => restoreWorldRelation(store, "missing", ["evidence:1"]), /not found/u);
  assert.throws(() => restoreWorldRelation(store, relation.id, []), /evidence/u);
  const restoredRelation = restoreWorldRelation(store, relation.id, ["evidence:restore"]);
  assert.equal(restoredRelation.status, "active");
  assert.equal(restoreWorldRelation(store, relation.id, ["evidence:restore"]).version, restoredRelation.version);
  store.seed("self_evolution_world_relation", "relation:legacy", {
    from: instance.id, to: application.id, kind: "instance_of", scope_envelope: projectScope, evidence_refs: [],
    created_at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(listWorldRelations(store, instance.id, true).some(item => item.id === "relation:legacy"), true);
  assert.throws(() => linkWorldEntities(store, { from: application.id, to: instance.id, kind: "instance_of", scope_envelope: projectScope }), /ApplicationInstance/u);
});

test("builtin scenarios are candidate seeds and can be activated explicitly", () => {
  const store = new MemoryStore();
  const seeds = ensureBuiltinScenarios(store, projectScope);
  assert.deepEqual(seeds.map(seed => seed.key), ["browser_operation", "acceptance", "diagnostic", "product_decision"]);
  assert.equal(listScenarios(store, projectScope).every(scenario => scenario.status === "candidate"), true);
  assert.equal(activateScenario(store, "browser_operation", projectScope).status, "active");
  assert.equal(listScenarios(store, projectScope, "active").length, 1);
});

test("scenario registries persist across restart and keep project/global keys separate", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-scenario-persist-"));
  try {
    const projectRoot = join(root, "project");
    await mkdir(projectRoot);
    const paths = { root: join(root, "data") } as CraftPaths;
    const projectFile = projectGovernancePath(paths, projectRoot);
    const globalFile = globalGovernancePath(paths);
    const input = {
      key: "acceptance", domain_hint: "experience" as const, selectors: { asset_kind: ["acceptance" as const] },
      applies_when: "when", excludes: "not", reuse_form: "procedure" as const, verification: "external" as const, status: "active" as const,
    };
    registerScenario(new FileGovernanceStore({ filePath: projectFile }), { ...input, scope_envelope: projectScope });
    registerScenario(new FileGovernanceStore({ filePath: globalFile }), { ...input, domain_hint: "knowledge", scope_envelope: { visibility: "global" } });
    const projectRestart = new FileGovernanceStore({ filePath: projectFile });
    const globalRestart = new FileGovernanceStore({ filePath: globalFile });
    assert.equal(listScenarios(projectRestart, projectScope).length, 1);
    assert.equal(listScenarios(projectRestart, { visibility: "global" }).length, 0);
    assert.equal(listScenarios(globalRestart, { visibility: "global" }).length, 1);
    assert.equal(listScenarios(projectRestart, projectScope)[0]?.domain_hint, "experience");
    assert.equal(listScenarios(globalRestart, { visibility: "global" })[0]?.domain_hint, "knowledge");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unknown World entities are retained for needs_review instead of becoming facts", () => {
  const store = new MemoryStore();
  const unknown = registerWorldEntity(store, { kind: "unknown", name: "unclassified subject", scope_envelope: projectScope });
  assert.equal(unknown.kind, "unknown");
  assert.equal(unknown.status, "needs_review");
  assert.deepEqual(listWorldEntities(store, projectScope, "unknown", "needs_review").map(item => item.id), [unknown.id]);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "bad status", scope_envelope: projectScope, status: "bad" as never }), /must start/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "review me", scope_envelope: projectScope, status: "needs_review" }), /only unknown/u);
});

test("World identity requirements separate systems from scoped connections and reject credentials", () => {
  const store = new MemoryStore();
  const system = registerWorldEntity(store, { kind: "system", name: "billing", scope_envelope: projectScope });
  assert.throws(() => registerWorldEntity(store, { kind: "device_runtime", name: "runtime", scope_envelope: projectScope }), /device_id/u);
  const runtimeIdentity = { device_id: "device:stable", os: "linux" };
  const runtimeHealthy = registerWorldEntity(store, { kind: "device_runtime", name: "linux", scope_envelope: projectScope,
    identity: runtimeIdentity, attributes: { health: "healthy" } });
  const runtimeDegraded = registerWorldEntity(store, { kind: "device_runtime", name: "linux", scope_envelope: projectScope,
    identity: runtimeIdentity, attributes: { health: "degraded" } });
  assert.equal(runtimeHealthy.id, runtimeDegraded.id);
  assert.throws(() => registerWorldEntity(store, { kind: "application_instance", name: "profile", scope_envelope: projectScope,
    identity: { application_id: "app:1" } }), /runtime_id/u);
  assert.throws(() => registerWorldEntity(store, { kind: "surface", name: "surfaceless", scope_envelope: projectScope,
    identity: { protocol: "web" } }), /system_id/u);
  assert.throws(() => registerWorldEntity(store, { kind: "surface", name: "familyless", scope_envelope: projectScope,
    identity: { system_id: system.id, protocol: "web" } }), /origin/u);
  assert.throws(() => registerWorldEntity(store, { kind: "page", name: "page", scope_envelope: projectScope,
    identity: { surface_id: "surface:1", route_pattern: "/orders", tenant: "acme", view_state: "detail" } }), /role/u);
  assert.throws(() => registerWorldEntity(store, { kind: "page", name: "page", scope_envelope: projectScope,
    identity: { surface_id: "surface:1", route_pattern: "/orders", tenant: "acme", role: false, view_state: "detail" } }), /role/u);
  assert.throws(() => registerWorldEntity(store, { kind: "endpoint", name: "endpoint", scope_envelope: projectScope,
    identity: { surface_id: "surface:1" } }), /path/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system_connection", name: "connection", scope_envelope: { visibility: "global" },
    identity: { system_id: system.id, tenant_id: "tenant:acme" } }), /global/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system_connection", name: "connection", scope_envelope: projectScope,
    identity: { system_id: system.id } }), /tenant or project/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system_connection", name: "connection", scope_envelope: projectScope,
    identity: { system_id: system.id, tenant_id: "tenant:acme", token: "secret-value" } }), /credentials/u);

  const connection = registerWorldEntity(store, { kind: "system_connection", name: "acme billing", scope_envelope: projectScope,
    identity: { system_id: system.id, tenant_id: "tenant:acme", project_scope_id: "project:alpha" } });
  assert.equal(connection.kind, "system_connection");
  assert.equal(connection.attributes.system_id, system.id);
  assert.equal("token" in connection.attributes, false);
  const numericConnection = registerWorldEntity(store, { kind: "system_connection", name: "numeric", scope_envelope: projectScope,
    identity: { system_id: system.id, project_scope_id: 1 } });
  assert.equal(numericConnection.attributes.project_scope_id, 1);
  assert.deepEqual(listWorldEntities(store, projectScope, "system"), [system]);
  assert.equal(listWorldEntities(store).length > 1, true);
  const revoked = registerWorldEntity(store, { kind: "device", name: "retired-device", scope_envelope: projectScope });
  store.save("self_evolution_world_entity", revoked.id, { ...revoked, status: "revoked" });
  assert.throws(() => confirmWorldEntity(store, revoked.id, ["evidence:1"]), /revoked/u);

  const lifecycle = registerWorldEntity(store, { kind: "system", name: "lifecycle", scope_envelope: projectScope });
  const confirmed = confirmWorldEntity(store, lifecycle.id, ["evidence:1"]);
  assert.throws(() => revokeWorldEntity(store, lifecycle.id, [], "retired"), /evidence/u);
  const retired = revokeWorldEntity(store, lifecycle.id, ["evidence:2"], "retired");
  assert.equal(retired.status, "revoked");
  assert.equal(revokeWorldEntity(store, lifecycle.id, ["evidence:2"], "retired").version, retired.version);
  assert.equal(resolveWorldEntity(store, "lifecycle"), null);
  assert.throws(() => rollbackWorldEntity(store, lifecycle.id, confirmed.version, []), /evidence/u);
  assert.throws(() => rollbackWorldEntity(store, lifecycle.id, retired.version, ["evidence:3"]), /earlier/u);
  const restored = rollbackWorldEntity(store, lifecycle.id, confirmed.version, ["evidence:3"]);
  assert.equal(restored.status, "confirmed");
  assert.equal(resolveWorldEntity(store, "lifecycle")?.id, lifecycle.id);
  const missingSnapshot = registerWorldEntity(store, { kind: "system", name: "legacy-history", scope_envelope: projectScope });
  store.save("self_evolution_world_entity", missingSnapshot.id, { ...missingSnapshot, version: 3, history: [] });
  assert.throws(() => rollbackWorldEntity(store, missingSnapshot.id, 1, ["evidence:4"]), /snapshot/u);
});
