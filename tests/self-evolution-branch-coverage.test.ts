import assert from "node:assert/strict";
import test from "node:test";
import type { GovernanceRecord, JsonObject, ScopeEnvelope, SelfEvolutionStore } from "../core/self-evolution/types.ts";
import { buildSelfEvolutionReceipt, selectReusableRecords } from "../core/self-evolution/context.ts";
import { accumulateCandidate, feedback, migrateLegacyStatus, normalizeStatus, promoteProject, search } from "../core/self-evolution/governance.ts";
import { canaryVisible, feedbackGlobal, globalRollbackRef, promoteGlobalCurrent, qualifyGlobalCandidate, resolveGlobalRollback, startGlobalCanary } from "../core/self-evolution/global.ts";
import { validateVerdict } from "../core/self-evolution/verdict.ts";
import { activateWorldEntity, confirmWorldEntity, getWorldEntity, listWorldEntities, listWorldRelations, mergeWorldEntities, normalizeScope, registerWorldEntity, scopesCompatible } from "../core/self-evolution/world-model.ts";
import { activateScenario, findScenario, listScenarios, matchScenario, registerScenario, retireScenario } from "../core/self-evolution/scenario.ts";
import { deriveAssetKind, normalizeTaskTrace, traceFeatures } from "../core/self-evolution/task-trace.ts";
import { confirmNote, createNote, listNotes, revokeNote } from "../core/self-evolution/notes-subject.ts";
import { selfEvolutionFeedback, selfEvolutionLookup, selfEvolutionLookupForContext, selfEvolutionNotes, selfEvolutionPromoteGlobal, selfEvolutionRecord, selfEvolutionScenario, selfEvolutionStatus, selfEvolutionWorldModel } from "../core/self-evolution/tools.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

class MemoryStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();
  find(kind: string, id: string, version?: number): JsonObject | null {
    const row = this.rows.get(`${kind}:${id}`);
    return !row || version !== undefined && Number(row.version) !== version ? null : row;
  }
  create(kind: string, id: string, value: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...value, id, version: Number(value.version ?? 1) };
    this.rows.set(key, row);
    return row;
  }
  save(kind: string, id: string, value: JsonObject, version?: number): JsonObject {
    const current = this.rows.get(`${kind}:${id}`);
    const row = { ...value, id, version: Number(version ?? value.version ?? current?.version ?? 1) };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }
  list(kind: string, limit = 1000, predicate?: (row: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()].filter(([key]) => key.startsWith(`${kind}:`)).map(([, value]) => value)
      .filter(value => !predicate || predicate(value)).slice(0, limit);
  }
}

const projectScope: ScopeEnvelope = { visibility: "project", project_ids: ["project:alpha"] };

function record(id: string, overrides: Partial<GovernanceRecord> = {}): GovernanceRecord {
  return {
    id, asset_kind: "procedure", asset_ref: { kind: "procedure", id: `asset:${id}`, version: 1, digest: `sha256:${id}` },
    content_digest: `sha256:${id}`, scenario_key: "coding", domain: "experience", scope_envelope: projectScope,
    status: "project_current", version: 1, source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [],
    history: [], feedback: [], created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", ...overrides,
  };
}

function persist(store: MemoryStore, value: GovernanceRecord): GovernanceRecord {
  return store.create("self_evolution_governance", value.id, value as unknown as JsonObject) as unknown as GovernanceRecord;
}

function verdictFor(value: GovernanceRecord, overrides: JsonObject = {}): JsonObject {
  return {
    schema_version: "craft.self-evolution.verdict.v1", candidate_id: value.id, candidate_digest: value.content_digest,
    candidate_version: value.version, contract_id: "contract:test", contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval", verified: true, report_passed: true, evidence_ref: "report:test",
    evidence_digest: `sha256:${"b".repeat(64)}`, evaluated_at: "2026-11-28T00:00:00.000Z",
    evaluator_session_id: "evaluator-session", evaluator_task_id: "evaluator-task",
    source_session_id: "source-session", source_task_id: "source-task", held_out: false,
    scope_envelope: value.scope_envelope, gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 }, ...overrides,
  };
}

test("context and verdict defensive branches", () => {
  const noProjectIds: ScopeEnvelope = { visibility: "project" };
  assert.deepEqual(buildSelfEvolutionReceipt([record("a")], { scope: noProjectIds, scenario_key: "coding", include_global: false }).entries, []);
  assert.deepEqual(selectReusableRecords([record("a")], { scope: noProjectIds, scenario_key: "coding", include_global: false }), []);
  assert.equal(buildSelfEvolutionReceipt([record("a"), record("b")], { scope: projectScope, scenario_key: "coding", include_global: false, limit: 1 }).entries.length, 1);
  assert.equal(selectReusableRecords([record("a"), record("b")], { scope: projectScope, scenario_key: "coding", include_global: false, limit: 1 }).length, 1);
  assert.deepEqual(selectReusableRecords([record("a", { scenario_key: "other" })], { scope: projectScope, scenario_key: "coding", include_global: false }), []);
  assert.equal(selectReusableRecords([record("a"), record("b", { content_digest: "sha256:a" })], { scope: projectScope, scenario_key: "coding", include_global: false }).length, 1);
  assert.deepEqual(buildSelfEvolutionReceipt([record("a", { scenario_key: "other" })], { scope: projectScope, scenario_key: "coding", include_global: false }).entries, []);
  assert.equal(buildSelfEvolutionReceipt([record("a"), record("b", { content_digest: "sha256:a" })], { scope: projectScope, scenario_key: "coding", include_global: false }).entries.length, 1);
  assert.deepEqual(buildSelfEvolutionReceipt([record("a", { scope_envelope: { visibility: "project" } })], { scope: projectScope, scenario_key: "coding", include_global: false }).entries, []);
  assert.deepEqual(selectReusableRecords([record("a", { status: "global_canary", scope_envelope: { visibility: "global" } })], { scope: projectScope, scenario_key: "coding", include_global: true }), []);
  assert.deepEqual(selectReusableRecords([record("a", { scope_envelope: { visibility: "project" } })], { scope: projectScope, scenario_key: "coding", include_global: false }), []);
  assert.equal(validateVerdict([], { candidate: record("a"), target: "project" }).allowed, false);
  const candidate = record("candidate");
  assert.equal(validateVerdict(verdictFor(candidate, { schema_version: "bad" }), { candidate, target: "project" }).allowed, false);
  assert.equal(validateVerdict(verdictFor(candidate, { candidate_id: "other" }), { candidate, target: "project" }).allowed, false);
  assert.equal(validateVerdict(verdictFor(candidate, { evaluator_task_id: "source-task" }), { candidate, target: "project" }).allowed, false);
  assert.equal(validateVerdict(verdictFor(candidate, { scope_envelope: null }), { candidate, target: "project" }).allowed, false);
  assert.equal(validateVerdict(verdictFor(candidate, { scope_envelope: { visibility: "bogus" } }), { candidate, target: "project" }).allowed, false);
});

test("global and governance branches", () => {
  const store = new MemoryStore();
  const blankProject = record("blank-project", { scope_envelope: { visibility: "global", project_ids: [""] }, status: "global_current" });
  persist(store, blankProject);
  const noCanary = persist(store, record("no-canary", { status: "global_current", scope_envelope: { visibility: "global" } }));
  assert.equal(globalRollbackRef(noCanary), null);
  assert.equal(resolveGlobalRollback(store, noCanary), null);
  assert.equal(canaryVisible({ ...noCanary, status: "global_canary" } as never, "project:alpha"), false);
  assert.throws(() => startGlobalCanary(store, { candidate_id: noCanary.id, canary_project_ids: ["project:alpha"], approval_ref: "a" }), /global_candidate/u);
  assert.throws(() => promoteGlobalCurrent(store, { candidate_id: persist(store, record("candidate-status", { status: "global_candidate", scope_envelope: { visibility: "global" } })).id, matched_pairs: 5, canary_passed: true, approval_ref: "a" }), /global_canary/u);
  assert.throws(() => accumulateCandidate(store, {
    asset_kind: "procedure", asset_ref: { kind: "procedure", id: "asset:x", version: 1, digest: "sha256:x" },
    content_digest: "sha256:x", scenario_key: "coding", scope_envelope: { visibility: "bad" as never },
  }), /visibility/u);
  assert.throws(() => accumulateCandidate(store, {
    asset_kind: "procedure", asset_ref: { kind: "procedure", id: "asset:x", version: 1, digest: "sha256:x" },
    content_digest: "sha256:x", scenario_key: "coding", scope_envelope: { visibility: "project" },
  }), /project_ids/u);
  assert.equal(normalizeStatus("project_current"), "project_current");
  assert.equal(migrateLegacyStatus("project_confirmed"), "project_confirmed");
  assert.deepEqual(search(store, { scope_envelope: projectScope, scenario_key: "missing" }).entries, []);
  const noSource = persist(store, record("no-source", { scope_envelope: { visibility: "project" } }));
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "coding" }).entries.some(entry => entry.id === noSource.id), false);
  const noDigestVerdict = { ...verdictFor(record("promotion-invalid")), evidence_digest: "" };
  const invalidPromotion = promoteProject(store, { candidate_id: persist(store, record("promotion-invalid", { status: "candidate" })).id, verdict: noDigestVerdict });
  assert.equal(invalidPromotion.record.status, "diagnostic");
  assert.match(JSON.stringify(invalidPromotion.record.promotion_refs), /invalid/u);
  const malformedFeedback = persist(store, record("malformed-feedback", { feedback: {} as never }));
  assert.equal(feedback(store, { candidate_id: malformedFeedback.id, asset_ref: malformedFeedback.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e", status: "degraded" }).status, "degraded");
  assert.equal(feedback(store, { candidate_id: malformedFeedback.id, asset_ref: malformedFeedback.asset_ref, receipt_id: "r2", session_id: "s2", task_id: "t2", turn_id: "u2", evidence_ref: "e2", status: "degraded" }).status, "degraded");
  assert.throws(() => feedback(store, { asset_ref: { ...malformedFeedback.asset_ref, digest: "sha256:wrong" }, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e", status: "confirmed", scope_envelope: projectScope }), /digest/u);
  assert.throws(() => feedback(store, { asset_ref: { ...malformedFeedback.asset_ref, id: "missing" }, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e", status: "confirmed" }), /not found/u);
  const missingProjectIds = persist(store, record("missing-project-ids", { scope_envelope: { visibility: "project" } }));
  assert.throws(() => feedback(store, { candidate_id: missingProjectIds.id, asset_ref: missingProjectIds.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e", status: "confirmed", scope_envelope: projectScope }), /scope/u);
  assert.throws(() => feedback(store, { candidate_id: missingProjectIds.id, asset_ref: missingProjectIds.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e", status: "confirmed", scope_envelope: { visibility: "project" } }), /scope/u);
  assert.throws(() => feedback(store, { receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e", status: "confirmed" }), /asset_ref|not found/u);
  assert.equal(search(store, { scope_envelope: { visibility: "project" }, scenario_key: "coding", limit: 1 }).entries.length, 0);
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "coding", limit: 1 }).entries.length <= 1, true);
  const globalCanary = persist(store, record("global-canary", { status: "global_canary", scope_envelope: { visibility: "global" }, scenario_key: "coding" }));
  assert.equal(search(store, { scope_envelope: { visibility: "project" }, scenario_key: "coding", include_global: true }).entries.some(entry => entry.id === globalCanary.id), false);
  const projectGlobal = persist(store, record("project-global", { status: "global_current", scope_envelope: { visibility: "project", project_ids: ["project:alpha"] }, scenario_key: "coding" }));
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "coding", include_global: true }).entries.some(entry => entry.id === projectGlobal.id), false);
  const limitStore = new MemoryStore();
  persist(limitStore, record("limit-a"));
  persist(limitStore, record("limit-b", { updated_at: "2026-01-02T00:00:00.000Z" }));
  assert.equal(search(limitStore, { scope_envelope: projectScope, scenario_key: "coding", limit: 1 }).entries.length, 1);
});

test("global qualification skips blank project ids and handles missing rollback snapshots", () => {
  const store = new MemoryStore();
  const digest = "sha256:global-qualify";
  const first = record("qualify-alpha", {
    content_digest: digest, status: "project_confirmed", evidence_refs: undefined as never,
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    feedback: [
      { status: "confirmed", session_id: "s1", task_id: "t1" },
      { status: "confirmed", session_id: "s2", task_id: "t2" },
    ],
  });
  persist(store, first);
  for (const [project, id] of [["project:beta", "qualify-beta"], ["project:gamma", "qualify-gamma"]] as const) {
    persist(store, record(id, {
      content_digest: digest, status: "project_confirmed", scope_envelope: { visibility: "project", project_ids: [project] },
      feedback: [{ status: "confirmed", session_id: `${id}-s1`, task_id: "t1" }, { status: "confirmed", session_id: `${id}-s2`, task_id: "t2" }],
    }));
  }
  persist(store, record("qualify-blank", {
    content_digest: digest, status: "project_confirmed", scope_envelope: { visibility: "project", project_ids: [""] },
    feedback: [{ status: "confirmed", session_id: "blank-s1", task_id: "t1" }, { status: "confirmed", session_id: "blank-s2", task_id: "t2" }],
  }));
  persist(store, record("qualify-no-projects", {
    content_digest: digest, status: "project_confirmed", scope_envelope: { visibility: "project" },
    feedback: [{ status: "confirmed", session_id: "none-s1", task_id: "t1" }, { status: "confirmed", session_id: "none-s2", task_id: "t2" }],
  }));
  const result = qualifyGlobalCandidate(store, {
    content_digest: digest, matched_pairs: 3, approval_ref: "approval:global",
    held_out: verdictFor(first, { held_out: true, scope_envelope: { visibility: "global", project_ids: ["project:alpha", "project:beta", "project:gamma"] } }) as never,
  });
  assert.equal(result.record.status, "global_candidate");
  const missingSnapshot = record("missing-snapshot", { rollback_ref: "missing" });
  assert.equal(resolveGlobalRollback(store, missingSnapshot), null);
});

test("world model scope and relation optional branches", () => {
  const store = new MemoryStore();
  assert.deepEqual(normalizeScope({ visibility: "project", project_ids: ["p"], device_ids: ["d"], user_id: "u", tenant_id: "t" }), {
    visibility: "project", project_ids: ["p"], device_ids: ["d"], user_id: "u", tenant_id: "t",
  });
  assert.throws(() => normalizeScope({ visibility: "project", project_ids: ["p"], user_id: 1 }), /user_id/u);
  assert.throws(() => normalizeScope({ visibility: "project", project_ids: ["p"], tenant_id: 1 }), /tenant_id/u);
  assert.equal(scopesCompatible({ visibility: "project", project_ids: [] }, { visibility: "project", project_ids: [] }), false);
  assert.equal(scopesCompatible({ visibility: "project" }, { visibility: "project" }), false);
  assert.equal(scopesCompatible({ visibility: "project", project_ids: ["p"] }, { visibility: "project" }), false);
  assert.equal(scopesCompatible({ visibility: "project" }, { visibility: "project", project_ids: ["p"] }), false);
  assert.equal(scopesCompatible({ visibility: "device", device_ids: [] }, { visibility: "device", device_ids: [] }), false);
  assert.equal(scopesCompatible({ visibility: "device" }, { visibility: "device" }), false);
  assert.equal(scopesCompatible({ visibility: "device", device_ids: ["d"] }, { visibility: "device" }), false);
  assert.equal(scopesCompatible({ visibility: "device" }, { visibility: "device", device_ids: ["d"] }), false);
  assert.equal(scopesCompatible({ visibility: "user", user_id: "u" }, projectScope), false);
  const system = registerWorldEntity(store, { kind: "system", name: "s", scope_envelope: projectScope, aliases: [] });
  const other = registerWorldEntity(store, { kind: "system", name: "o", scope_envelope: projectScope });
  assert.equal(listWorldEntities(store, projectScope, "system", "observed").length, 2);
  assert.equal(listWorldRelations(store, system.id).length, 0);
  assert.throws(() => mergeWorldEntities(store, system.id, other.id, []), /evidence/u);
  assert.throws(() => confirmWorldEntity(store, "missing", ["evidence:1"]), /not found/u);
  assert.throws(() => activateWorldEntity(store, system.id, ["evidence:1"]), /confirmed/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "x", scope_envelope: { visibility: "user" } as never }), /user_id/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "x", scope_envelope: { visibility: "device" } as never }), /device_ids/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "x".repeat(600), scope_envelope: projectScope }), /exceeds/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "x", scope_envelope: projectScope, identity: [] as never }), /must be an object/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "x", scope_envelope: projectScope, aliases: "x" as never }), TypeError);
  const badStore = new MemoryStore();
  const raw = badStore.create("self_evolution_world_entity", "raw:bad", {
    kind: "system", name: "raw", scope_envelope: projectScope, status: "observed", aliases: "bad", attributes: {},
  });
  assert.throws(() => getWorldEntity(badStore, String(raw.id)), /aliases must be an array/u);
  const versionStore = new MemoryStore();
  const versionRaw = versionStore.create("self_evolution_world_entity", "raw:version", {
    kind: "system", name: "raw", scope_envelope: projectScope, status: "observed", aliases: [], attributes: {},
  });
  delete versionRaw.version;
  assert.equal(listWorldEntities(versionStore)[0]?.version, 1);
  const withId = registerWorldEntity(store, { kind: "system", name: "with-id", id: "system:explicit", scope_envelope: projectScope, attributes: { key: "value" } });
  assert.equal(withId.id, "system:explicit");
  assert.equal(registerWorldEntity(store, { kind: "system", name: "with-id", id: "system:explicit", scope_envelope: projectScope }).id, "system:explicit");
  assert.equal(listWorldEntities(store).length > 0, true);
  assert.equal(listWorldRelations(store).length, 0);
  const confirmed = confirmWorldEntity(store, system.id, ["evidence:1"]);
  assert.throws(() => activateWorldEntity(store, confirmed.id, []), /requires evidence/u);
  assert.throws(() => mergeWorldEntities(store, system.id, system.id, ["evidence:1"]), /itself/u);
  const revoked = registerWorldEntity(store, { kind: "system", name: "revoked", scope_envelope: projectScope });
  store.save("self_evolution_world_entity", revoked.id, { ...getWorldEntity(store, revoked.id) as unknown as JsonObject, status: "revoked" });
  assert.throws(() => mergeWorldEntities(store, revoked.id, system.id, ["evidence:1"]), /revoked/u);
  assert.deepEqual(listWorldEntities(store, projectScope, "system", "active"), []);
});

test("scenario and task trace optional branches", () => {
  const store = new MemoryStore();
  const base = { domain_hint: "experience" as const, scope_envelope: projectScope, selectors: { asset_kind: ["procedure" as const] },
    applies_when: "when", excludes: "not", reuse_form: "procedure" as const, verification: "external" as const };
  assert.throws(() => registerScenario(store, { ...base, key: "bad-selector", selectors: null as never }), /selectors/u);
  assert.throws(() => registerScenario(store, { ...base, key: "version-default", version: 0 }), /version/u);
  assert.throws(() => registerScenario(store, { ...base, key: "missing-applies", applies_when: "" }), /applies_when/u);
  assert.throws(() => registerScenario(store, { ...base, key: "long-key".repeat(30) }), /key/u);
  assert.throws(() => registerScenario(store, { ...base, key: "bad-parent", parent_key: "x".repeat(200) }), /parent_key/u);
  const scenario = registerScenario(store, { ...base, key: "parent", status: "active" });
  assert.equal(listScenarios(store, projectScope, "active").length, 1);
  assert.equal(listScenarios(store).length >= 1, true);
  assert.equal(findScenario(store, scenario.key, projectScope).key, "parent");
  assert.throws(() => findScenario(store, "missing", projectScope), /not found/u);
  assert.equal(retireScenario(store, scenario.key, projectScope).status, "retired");
  const rawStore = new MemoryStore();
  const baseRecord = {
    key: "raw.scenario", domain_hint: "experience", applies_when: "when", excludes: "not",
    reuse_form: "procedure", verification: "external", status: "active", scope_envelope: projectScope,
  };
  rawStore.create("self_evolution_scenario", "raw:empty", { ...baseRecord, selectors: {} });
  rawStore.create("self_evolution_scenario", "raw:unknown", { ...baseRecord, key: "raw.unknown", selectors: { unknown: ["x"] } });
  delete (rawStore.find("self_evolution_scenario", "raw:empty") as JsonObject).version;
  assert.equal(listScenarios(rawStore)[0]?.version, 1);
  assert.equal(matchScenario(rawStore, normalizeTaskTrace({ goal: "g", source_kind: "document", scope: projectScope, session_id: "s", task_id: "t",
    steps: [], artifacts: [], verifier: { kind: "external", outcome: "unknown" } }), projectScope).status, "unclassified");
  const trace = normalizeTaskTrace({ goal: "g", source_kind: "document", scope: projectScope, session_id: "s", task_id: "t",
    steps: [], artifacts: [{ kind: "document", ref: "a", digest: "sha256:a" }], verifier: { kind: "external", outcome: "unknown" } });
  assert.equal(deriveAssetKind(trace), "note");
  assert.equal(traceFeatures(trace).artifact_kind?.[0], "document");
  assert.throws(() => normalizeTaskTrace({ ...trace, artifacts: [{ kind: "bad", ref: "r", digest: "d" }] }), /artifacts\[0\]\.kind/u);
  const optionalArtifact = normalizeTaskTrace({ ...trace, artifacts: [{ kind: "document", ref: "r", digest: "d" }] });
  assert.equal(optionalArtifact.artifacts[0]?.runtime, undefined);
  assert.equal(optionalArtifact.artifacts[0]?.entrypoint, undefined);
  const stepArtifact = normalizeTaskTrace({ ...trace, steps: [{ kind: "tool", name: "browser", outcome: "passed",
    artifact_refs: [{ kind: "script", ref: "r", digest: "d", runtime: "node", entrypoint: "main" }] }] });
  assert.equal(stepArtifact.steps[0]?.artifact_refs?.[0]?.runtime, "node");
  assert.equal(stepArtifact.steps[0]?.artifact_refs?.[0]?.entrypoint, "main");
  assert.throws(() => normalizeTaskTrace({ ...trace, steps: [{ kind: "tool", name: "browser", outcome: "passed",
    artifact_refs: [{ kind: "bad", ref: "r", digest: "d" }] }] }), /artifact kind is unsupported/u);
  assert.equal(normalizeTaskTrace({ goal: "g", source_kind: "document", scope: projectScope, session_id: "s", task_id: "t",
    verifier: { kind: "external", outcome: "unknown" } }).artifacts.length, 0);
  assert.throws(() => normalizeTaskTrace({ goal: "g".repeat(3000), source_kind: "document", scope: projectScope, session_id: "s", task_id: "t", steps: [], artifacts: [], verifier: { kind: "external", outcome: "unknown" } }), /goal/u);
  assert.throws(() => normalizeTaskTrace([]), /task_trace must be an object/u);
  assert.throws(() => normalizeTaskTrace({ goal: "g", source_kind: "document", scope: projectScope, session_id: "s", task_id: "t", steps: {}, artifacts: [], verifier: { kind: "external", outcome: "unknown" } }), /steps/u);
  assert.throws(() => normalizeTaskTrace({ goal: "g", source_kind: "document", scope: projectScope, session_id: "s", task_id: "t", steps: [], artifacts: [], verifier: { kind: "external", outcome: "unknown" }, user_corrections: [1] }), /user_corrections/u);
});

test("notes and tool facade optional branches", async () => {
  const store = new MemoryStore();
  assert.throws(() => createNote(store, null as never), /note input/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "x", source_refs: [1] as never }), /source_refs/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "x", source_refs: "x" as never }), /must be an array/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "bad ref", scope_envelope: projectScope, text: "x" }), /stable World reference/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "" }), /text/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "x".repeat(600) }), /exceeds/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "x", source_refs: [null] as never }), /must be an object/u);
  const note = createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "x", source_refs: [{}] });
  assert.equal(createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "x", source_refs: [{}] }).id, note.id);
  assert.throws(() => confirmNote(store, "missing"), /note not found/u);
  assert.throws(() => revokeNote(store, "missing"), /note not found/u);
  assert.equal(listNotes(store, projectScope, undefined, "observed").length, 1);
  createNote(store, { subject_type: "surface", subject_ref: "surface:1", scope_envelope: projectScope, text: "surface" });
  assert.equal(listNotes(store, projectScope, "page", "confirmed").length, 0);
  assert.equal(listNotes(store, projectScope, "surface", "observed").length, 1);
  const rawStore = new MemoryStore();
  rawStore.create("self_evolution_note", "note:raw", {
    subject_type: "page", subject_ref: "page:raw", scope_envelope: projectScope, text: "raw", status: "observed", source_refs: [],
  });
  const rawRow = rawStore.find("self_evolution_note", "note:raw") as JsonObject;
  delete rawRow.version;
  assert.equal(listNotes(rawStore, projectScope)[0]?.version, 1);
  assert.equal(confirmNote(rawStore, "note:raw").status, "confirmed");
  const rawRevoke = rawStore.create("self_evolution_note", "note:raw-revoke", {
    subject_type: "page", subject_ref: "page:raw-revoke", scope_envelope: projectScope, text: "raw", status: "observed", source_refs: [],
  });
  delete rawRevoke.version;
  assert.equal(revokeNote(rawStore, "note:raw-revoke").status, "revoked");

  const root = await mkdtemp(join(tmpdir(), "craft-branch-tools-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: `${"a".repeat(32)}.${"b".repeat(32)}`, project_root: project };
  try {
    assert.throws(() => selfEvolutionRecord(paths, { ...base, scope: {}, content_digest: "sha256:x", scenario_key: "x" }), /canonical project scope/u);
    assert.throws(() => selfEvolutionRecord(paths, { ...base, scope: { id: "project:x" }, content_digest: "sha256:x", scenario_key: "x", project_root: "" }), /project_root/u);
    const first = selfEvolutionRecord(paths, { ...base, scope: { id: "project:x" }, asset_ref: { kind: null, id: "asset:x", digest: "sha256:x", version: 1 }, content_digest: "sha256:x", scenario_key: "x" });
    assert.equal((first.record as { asset_ref: { kind: string } }).asset_ref.kind, "artifact");
    selfEvolutionRecord(paths, { ...base, scope: { id: "plain" }, asset_ref: { kind: "artifact", id: "asset:plain", digest: "sha256:plain", version: 1 }, content_digest: "sha256:plain", scenario_key: "x" });
    selfEvolutionRecord(paths, { ...base, project_scope_id: "plain", asset_ref: { kind: "artifact", id: "asset:plain2", digest: "sha256:plain2", version: 1 }, content_digest: "sha256:plain2", scenario_key: "x" });
    selfEvolutionRecord(paths, { ...base, scope: { id: "project:x" }, asset_ref: { kind: "artifact", id: "asset:trace", digest: "sha256:trace", version: 1 }, task_trace: {
      goal: "g", source_kind: "document", scope: projectScope, session_id: "s", task_id: "t", steps: [],
      artifacts: [], verifier: { kind: "external", outcome: "unknown" },
    } });
    selfEvolutionLookup(paths, { ...base, scope: { id: "project:x" }, scenario_key: "x" });
    selfEvolutionLookup(paths, { ...base, scope: { id: "project:x" }, scenario_key: "x", include_global: true });
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, scope: { id: "project:x" }, content_digest: "" }), /content_digest/u);
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, scope: { id: "project:x" }, action: "rollback", candidate_id: "missing" }), /global record not found/u);
    assert.throws(() => selfEvolutionFeedback(paths, { ...base, scope: { id: "project:x" }, target_scope: "global", candidate_id: "missing", status: "degraded", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" }), /not found/u);
    assert.deepEqual((selfEvolutionLookupForContext(paths, { project_root: project, scope: { id: "project:x" }, scenario_key: "missing" }) as unknown as { entries: unknown[] }).entries, []);
    assert.equal((selfEvolutionStatus(paths, { ...base, scope: { id: "project:x" } }).project_total as number) >= 1, true);
    selfEvolutionWorldModel(paths, { ...base, scope: { id: "project:x" }, action: "list" });
    assert.throws(() => selfEvolutionWorldModel(paths, { ...base, scope: { id: "project:x" }, action: "get", id: "missing" }), /not found/u);
    selfEvolutionWorldModel(paths, { ...base, scope: { id: "project:x" }, query: "none" });
    selfEvolutionWorldModel(paths, { ...base, scope: { id: "project:x" }, name: "none" });
    selfEvolutionWorldModel(paths, { ...base, scope: { id: "project:x" }, action: "register", id: "system:explicit", kind: "system", name: "explicit", attributes: {}, status: "candidate" });
    selfEvolutionScenario(paths, { ...base, scope: { id: "project:x" }, action: "list" });
    selfEvolutionScenario(paths, { ...base, scope: { id: "project:x" }, action: "register", key: "versioned.scenario", domain_hint: "experience",
      selectors: { asset_kind: ["procedure"] }, applies_when: "when", excludes: "not", reuse_form: "procedure", verification: "external",
      version: 2, parent_key: "parent.scenario" });
    selfEvolutionScenario(paths, { ...base, scope: { id: "project:x" } });
    selfEvolutionNotes(paths, { ...base, scope: { id: "project:x" }, action: "list" });
    selfEvolutionNotes(paths, { ...base, scope: { id: "project:x" } });
    const confirmedNote = selfEvolutionNotes(paths, { ...base, scope: { id: "project:x" }, action: "create", subject_type: "page", subject_ref: "page:tool", text: "page", status: "confirmed" });
    selfEvolutionNotes(paths, { ...base, scope: { id: "project:x" }, action: "confirm", id: (confirmedNote as { id: string }).id, expected_version: (confirmedNote as { version: number }).version });
    selfEvolutionNotes(paths, { ...base, scope: { id: "project:x" }, action: "revoke", id: (confirmedNote as { id: string }).id, expected_version: (confirmedNote as { version: number }).version, reason: "stale" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
