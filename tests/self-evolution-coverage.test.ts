import assert from "node:assert/strict";
import test from "node:test";
import type { GovernanceRecord, JsonObject, ScopeEnvelope, SelfEvolutionStore } from "../core/self-evolution/types.ts";
import { accumulateCandidate, feedback, migrateLegacyStatus, normalizeStatus, promoteProject, search } from "../core/self-evolution/governance.ts";
import { feedbackGlobal, globalRollbackRef, promoteGlobalCurrent, qualifyGlobalCandidate, resolveGlobalRollback, restoreGlobalRollback, startGlobalCanary } from "../core/self-evolution/global.ts";
import { buildSelfEvolutionReceipt, selectReusableRecords } from "../core/self-evolution/context.ts";
import { confirmNote, createNote, listNotes, revokeNote } from "../core/self-evolution/notes-subject.ts";
import { activateWorldEntity, confirmWorldEntity, getWorldEntity, linkWorldEntities, listWorldEntities, listWorldRelations, mergeWorldEntities, registerWorldEntity, resolveWorldEntity, scopesCompatible } from "../core/self-evolution/world-model.ts";
import { activateScenario, ensureBuiltinScenarios, matchScenario, registerScenario, retireScenario } from "../core/self-evolution/scenario.ts";
import { deriveAssetKind, normalizeTaskTrace, traceFeatures } from "../core/self-evolution/task-trace.ts";
import { validateVerdict } from "../core/self-evolution/verdict.ts";

class CoverageStore implements SelfEvolutionStore {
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
    const resolvedVersion = Number(payload.version ?? current?.version ?? version ?? 1);
    const row = { ...payload, id, version: resolvedVersion };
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
}

const projectScope: ScopeEnvelope = { visibility: "project", project_ids: ["project:alpha"] };

function record(id: string, options: Partial<GovernanceRecord> = {}): GovernanceRecord {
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
    ...options,
  };
}

function verdictFor(value: GovernanceRecord, overrides: JsonObject = {}): JsonObject {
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
    evidence_ref: "report:test",
    evidence_digest: `sha256:${"b".repeat(64)}`,
    evaluated_at: "2026-11-28T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: value.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
    ...overrides,
  };
}

function persist(store: CoverageStore, value: GovernanceRecord): GovernanceRecord {
  return store.create("self_evolution_governance", value.id, value as unknown as JsonObject) as unknown as GovernanceRecord;
}

test("context projection ignores zero limits, unbounded budgets and malformed records", () => {
  const input = { scope: projectScope, scenario_key: "coding", include_global: false };
  assert.deepEqual(buildSelfEvolutionReceipt([record("a")], { ...input, limit: 0 }).entries, []);
  assert.equal(buildSelfEvolutionReceipt([record("a")], { ...input, limit: 999 }).entries.length, 1);
  assert.deepEqual(selectReusableRecords([record("a", { scope_envelope: { visibility: "project" } })], input), []);
  assert.deepEqual(selectReusableRecords([record("a", { status: "global_current", scope_envelope: { visibility: "global" } })], input), []);
  assert.deepEqual(selectReusableRecords([record("a", { status: "global_canary", scope_envelope: { visibility: "global" } })], input), []);
  assert.equal(selectReusableRecords([record("a", { status: "global_canary", scope_envelope: { visibility: "global", project_ids: ["project:alpha"] } })], { ...input, include_global: true }).length, 1);
  assert.deepEqual(selectReusableRecords([record("a", { scope_envelope: { visibility: "device", device_ids: ["device:a"] } })], input), []);
  assert.deepEqual(selectReusableRecords([record("a", { status: "global_current", scope_envelope: { visibility: "project", project_ids: ["project:alpha"] } })], input), []);
  assert.deepEqual(selectReusableRecords([record("a", { status: "global_canary", scope_envelope: { visibility: "project", project_ids: ["project:alpha"] } })], { ...input, include_global: true }), []);
  assert.deepEqual(selectReusableRecords([record("a", { status: "global_canary", scope_envelope: { visibility: "global", project_ids: ["project:beta"] } })], { ...input, include_global: true }), []);
});

test("search clamps limits and skips records without digest", () => {
  const store = new CoverageStore();
  persist(store, record("current"));
  persist(store, record("empty", { content_digest: "" }));
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "coding", limit: 0 }).entries.length, 0);
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "", limit: 10 }).entries.length, 0);
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "coding", limit: 10 }).entries.length, 1);
  assert.equal(search(store, { scope_envelope: projectScope, scenario_key: "coding", limit: 999 }).entries.length, 1);
});

test("governance normalizes legacy inputs and rejects malformed accumulation and feedback", () => {
  const store = new CoverageStore();
  assert.equal(normalizeStatus("project_confirmed"), "project_confirmed");
  assert.equal(migrateLegacyStatus("candidate"), "candidate");
  assert.throws(() => normalizeStatus(42), /unsupported/u);
  const base = {
    asset_kind: "procedure" as const,
    asset_ref: { kind: "procedure" as const, id: "asset:x", version: 1, digest: "sha256:x" },
    content_digest: "sha256:x",
    scenario_key: "coding",
    scope_envelope: projectScope,
  };
  assert.throws(() => accumulateCandidate(store, { ...base, asset_kind: "bad" as never }), /asset kind/u);
  assert.throws(() => accumulateCandidate(store, { ...base, asset_ref: null as never }), /asset_ref/u);
  assert.throws(() => accumulateCandidate(store, { ...base, content_digest: "" }), /content_digest/u);
  assert.throws(() => accumulateCandidate(store, { ...base, scenario_key: "" }), /scenario_key/u);
  const current = persist(store, record("asset-only"));
  const assetFeedback = feedback(store, {
    asset_ref: current.asset_ref,
    receipt_id: "r",
    session_id: "s",
    task_id: "t",
    turn_id: "u",
    evidence_ref: "e",
    status: "confirmed",
    scope_envelope: projectScope,
  });
  assert.equal(assetFeedback.id, current.id);
  assert.throws(() => feedback(store, {
    asset_ref: { ...current.asset_ref, id: "missing" },
    receipt_id: "r",
    session_id: "s",
    task_id: "t",
    turn_id: "u",
    evidence_ref: "e",
    status: "confirmed",
  }), /not found/u);
  assert.throws(() => feedback(store, {
    candidate_id: current.id,
    receipt_id: "r",
    session_id: "s",
    task_id: "t",
    turn_id: "u",
    evidence_ref: "e",
    status: "confirmed",
  }), /asset_ref/u);
});

test("promote rejects invalid verdicts and keeps idempotent evaluations", () => {
  const store = new CoverageStore();
  const candidate = persist(store, record("candidate", { status: "candidate" }));
  assert.throws(() => promoteProject(store, { candidate_id: "missing", verdict: verdictFor(candidate) }), /candidate not found/u);
  const promoted = promoteProject(store, { candidate_id: candidate.id, verdict: verdictFor(candidate) });
  assert.equal(promoted.record.status, "project_current");
  const repeat = promoteProject(store, { candidate_id: candidate.id, verdict: verdictFor(candidate) });
  assert.equal(repeat.idempotent, true);
  const invalid = validateVerdict(null, { candidate, target: "project" });
  assert.equal(invalid.allowed, false);
  const sessionOnly = validateVerdict(verdictFor(record("session-only", { source_refs: [{ session_id: "s" }] })), {
    candidate: record("session-only", { source_refs: [{ session_id: "s" }] }),
    target: "project",
  });
  assert.equal(sessionOnly.allowed, true);
  const taskOnly = record("task-only", { source_refs: [{ task_id: "t" }] });
  assert.equal(validateVerdict(verdictFor(taskOnly), { candidate: taskOnly, target: "project" }).allowed, true);
  const noSource = record("no-source");
  assert.equal(validateVerdict(verdictFor(noSource), { candidate: noSource, target: "project" }).allowed, true);
  const bareDigest = verdictFor(candidate, { evidence_digest: "a".repeat(64) });
  assert.equal(validateVerdict(bareDigest, { candidate, target: "project" }).allowed, true);
  const malformedExpiry = verdictFor(candidate, { contract_expires_at: "not-a-date" });
  assert.equal(validateVerdict(malformedExpiry, { candidate, target: "project" }).allowed, false);
  const futureExpiry = verdictFor(candidate, { contract_expires_at: "2099-01-01T00:00:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" });
  assert.equal(validateVerdict(futureExpiry, { candidate, target: "project" }).allowed, true);
  const deviceScope = verdictFor(candidate, { scope_envelope: { visibility: "device", device_ids: ["device:a"], user_id: "u", tenant_id: "t" } });
  assert.equal(validateVerdict(deviceScope, { candidate, target: "project" }).allowed, false);
});

test("feedback covers revoked, degraded, duplicate, scope and asset mismatch branches", () => {
  const store = new CoverageStore();
  const current = persist(store, record("current"));
  const base = {
    candidate_id: current.id,
    asset_ref: current.asset_ref,
    receipt_id: "receipt",
    session_id: "session",
    task_id: "task",
    turn_id: "turn",
    evidence_ref: "evidence",
    status: "degraded" as const,
  };
  assert.throws(() => feedback(store, { ...base, receipt_id: "" }), /receipt_id/u);
  assert.throws(() => feedback(store, { ...base, asset_ref: { ...current.asset_ref, id: "other" } }), /does not match/u);
  const degraded = feedback(store, base);
  assert.equal(degraded.status, "degraded");
  assert.equal(feedback(store, base).version, degraded.version);
  assert.throws(() => feedback(store, { ...base, status: "confirmed" }), /reusable/u);
  const revoked = feedback(store, { ...base, status: "revoked" });
  assert.equal(revoked.status, "revoked");
  assert.equal(feedback(store, { ...base, status: "revoked" }).status, "revoked");
  assert.throws(() => feedback(store, { ...base, status: "degraded", scope_envelope: { visibility: "project", project_ids: ["project:beta"] } }), /scope/u);
  assert.throws(() => feedback(store, { ...base, status: "degraded", scope_envelope: { visibility: "device", device_ids: ["device:a"] } }), /scope/u);
  assert.throws(() => feedback(store, { ...base, status: "degraded", scope_envelope: { visibility: "global" } }), /scope/u);
  assert.throws(() => feedback(store, { ...base, status: "degraded", candidate_id: "missing" }), /not found/u);
});

test("global governance covers guard errors and terminal transitions", () => {
  const store = new CoverageStore();
  const candidate = persist(store, record("global-candidate", { status: "global_candidate", scope_envelope: { visibility: "global", project_ids: ["project:alpha"] } }));
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: "", matched_pairs: 3, held_out: verdictFor(candidate) as never, approval_ref: "a" }), /content_digest/u);
  assert.throws(() => startGlobalCanary(store, { candidate_id: "missing", canary_project_ids: ["project:alpha"], approval_ref: "a" }), /not found/u);
  assert.throws(() => startGlobalCanary(store, { candidate_id: candidate.id, canary_project_ids: [], approval_ref: "a" }), /empty/u);
  const canary = startGlobalCanary(store, { candidate_id: candidate.id, canary_project_ids: ["project:alpha"], approval_ref: "a" });
  assert.equal(canary.status, "global_canary");
  assert.throws(() => promoteGlobalCurrent(store, { candidate_id: "missing", matched_pairs: 5, canary_passed: true, approval_ref: "a" }), /not found/u);
  assert.throws(() => promoteGlobalCurrent(store, { candidate_id: canary.id, matched_pairs: 5, canary_passed: false, approval_ref: "a" }), /canary/u);
  const current = promoteGlobalCurrent(store, { candidate_id: canary.id, matched_pairs: 5, canary_passed: true, approval_ref: "a" });
  assert.equal(current.status, "global_current");
  assert.throws(() => feedbackGlobal(store, { candidate_id: current.id, status: "confirmed" as never, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" }), /degraded or revoked/u);
  assert.throws(() => feedbackGlobal(store, { candidate_id: current.id, status: "degraded", receipt_id: "", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" }), /receipt_id/u);
  assert.throws(() => feedbackGlobal(store, { candidate_id: "missing", status: "degraded", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" }), /not found/u);
  assert.equal(globalRollbackRef(current), null);
  assert.equal(resolveGlobalRollback(store, current), null);
  assert.throws(() => restoreGlobalRollback(store, current), /no audited/u);
  const degraded = feedbackGlobal(store, { candidate_id: current.id, status: "degraded", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" });
  assert.ok(globalRollbackRef(degraded));
  assert.ok(resolveGlobalRollback(store, degraded));
  const restored = restoreGlobalRollback(store, degraded);
  assert.equal(restored.status, "global_current");
  assert.equal(restored.review_status, "resolved");
});

test("notes and world model cover malformed lifecycle branches", () => {
  const store = new CoverageStore();
  const note = createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "owner" });
  const noteId = store.list("self_evolution_note", 10)[0]!.id as string;
  assert.equal(note.status, "observed");
  assert.equal(listNotes(store, projectScope, "page", "observed").length, 1);
  const confirmedNote = confirmNote(store, noteId);
  assert.equal(confirmedNote.status, "confirmed");
  assert.equal(revokeNote(store, noteId).status, "revoked");
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:2", scope_envelope: projectScope, text: "x", status: "bad" as never }), /status/u);
  assert.throws(() => confirmNote(store, "missing"), /not found/u);

  const system = registerWorldEntity(store, { kind: "system", name: "billing", scope_envelope: projectScope, status: "candidate" });
  const active = activateWorldEntity(store, confirmWorldEntity(store, system.id, ["evidence:1"]).id, ["evidence:2"]);
  assert.equal(active.status, "active");
  const unknown = registerWorldEntity(store, { kind: "unknown" as never, name: "unclassified", scope_envelope: projectScope });
  assert.equal(unknown.status, "needs_review");
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "bad-review", scope_envelope: projectScope, status: "needs_review" as never }), /only unknown/u);
  assert.throws(() => registerWorldEntity(store, { kind: "system", name: "bad-status", scope_envelope: projectScope, status: "active" as never }), /must start/u);
  const application = registerWorldEntity(store, { kind: "application", name: "chrome", scope_envelope: projectScope, aliases: ["browser"] });
  const runtime = registerWorldEntity(store, { kind: "device_runtime", name: "windows", scope_envelope: projectScope, identity: { device_id: "device:1" } });
  const instance = registerWorldEntity(store, { kind: "application_instance", name: "profile-a", scope_envelope: projectScope,
    identity: { application_id: application.id, runtime_id: runtime.id } });
  assert.throws(() => linkWorldEntities(store, { from: application.id, to: instance.id, kind: "instance_of", scope_envelope: projectScope }), /ApplicationInstance/u);
  assert.equal(linkWorldEntities(store, { from: instance.id, to: application.id, kind: "instance_of", scope_envelope: projectScope }).kind, "instance_of");
  assert.equal(linkWorldEntities(store, { from: instance.id, to: application.id, kind: "instance_of", scope_envelope: projectScope }).kind, "instance_of");
  assert.equal(scopesCompatible({ visibility: "global" }, { visibility: "global" }), true);
  assert.equal(scopesCompatible({ visibility: "global" }, projectScope), true);
  assert.equal(scopesCompatible({ visibility: "project", project_ids: ["project:alpha"] }, { visibility: "project", project_ids: ["project:alpha"] }), true);
  assert.equal(resolveWorldEntity(store, "billing", projectScope)?.id, system.id);
  assert.equal(resolveWorldEntity(store, "missing", projectScope), null);
  assert.deepEqual(listWorldEntities(store), listWorldEntities(store, projectScope));
  assert.equal(getWorldEntity(store, active.id)?.status, "active");
  assert.equal(listWorldEntities(store, projectScope, "system", "active").length, 1);
  assert.equal(resolveWorldEntity(store, "billing")?.id, system.id);
  const legacy = registerWorldEntity(store, { kind: "system", name: "legacy", scope_envelope: projectScope });
  assert.equal(getWorldEntity(store, legacy.id)?.status, "observed");
  assert.equal(listWorldRelations(store, legacy.id).length, 0);
  const merged = mergeWorldEntities(store, legacy.id, system.id, ["evidence:alias"]);
  assert.equal(merged.source.status, "merged");
  assert.equal(listWorldRelations(store).length, 2);
  assert.equal(listWorldRelations(store, merged.source.id).length, 1);
  assert.throws(() => confirmWorldEntity(store, merged.source.id, ["evidence:3"]), /merged/u);
});

test("scenario and task trace cover rejection and fallback paths", () => {
  const store = new CoverageStore();
  const base = { key: "x", domain_hint: "experience" as const, selectors: { asset_kind: ["procedure" as const] },
    applies_when: "when", excludes: "not", reuse_form: "procedure" as const, verification: "external" as const, scope_envelope: projectScope };
  const active = registerScenario(store, { ...base, status: "active" });
  assert.equal(retireScenario(store, active.key, projectScope).status, "retired");
  assert.throws(() => registerScenario(store, { ...base, key: "bad key" }), /key/u);
  assert.throws(() => registerScenario(store, { ...base, key: "selectors", selectors: {} }), /selector/u);
  assert.throws(() => registerScenario(store, { ...base, key: "selector-type", selectors: { asset_kind: "procedure" as never } }), /non-empty array/u);
  assert.throws(() => registerScenario(store, { ...base, key: "version", version: 0 }), /version/u);
  const trace = normalizeTaskTrace({ goal: "g", source_kind: "tool_trace", scope: projectScope, session_id: "s", task_id: "t",
    steps: [], artifacts: [], verifier: { kind: "test", outcome: "failed" } });
  assert.equal(deriveAssetKind(trace), "diagnostic");
  assert.throws(() => normalizeTaskTrace({ ...trace, verifier: { kind: "external", outcome: "bad" } }), /verifier\.outcome/u);
  const rich = normalizeTaskTrace({
    goal: "rich", source_kind: "failure", scope: projectScope, session_id: "s", task_id: "t",
    steps: [
      { kind: "command", name: "shell", outcome: "failed", input_digest: "sha256:in", artifact_refs: [{ kind: "test_report", ref: "report:1", digest: "sha256:r" }] },
      { kind: "ui_action", name: "click", outcome: "unknown" },
      { kind: "edit", name: "patch", outcome: "passed" },
    ],
    artifacts: [{ kind: "script", ref: "scripts/run.sh", digest: "sha256:s", runtime: "node", entrypoint: "main" }],
    verifier: { kind: "command", outcome: "failed", evidence_ref: "evidence:x" },
    user_corrections: ["fix"],
    approvals: [],
  });
  const features = traceFeatures(rich);
  assert.deepEqual(features.source_kind, ["failure"]);
  assert.deepEqual(features.command_kind, ["shell"]);
  assert.deepEqual(features.ui_action, ["click"]);
  assert.deepEqual(features.runtime_kind, ["node"]);
  assert.deepEqual(features.file_glob, ["scripts/run.sh"]);
  assert.equal(deriveAssetKind(rich), "diagnostic");
  assert.equal(deriveAssetKind(normalizeTaskTrace({ ...trace, verifier: { kind: "test", outcome: "passed" }, artifacts: [
    { kind: "document", ref: "doc:1", digest: "sha256:d" },
    { kind: "script", ref: "script:1", digest: "sha256:s" },
  ] })), "script_artifact");
  assert.equal(deriveAssetKind(normalizeTaskTrace({ ...trace, verifier: { kind: "test", outcome: "passed" },
    steps: [{ kind: "tool", name: "browser", outcome: "passed", artifact_refs: [{ kind: "script", ref: "script:2", digest: "sha256:s2" }] }] })), "procedure");
  assert.equal(ensureBuiltinScenarios(store, projectScope).length, 4);
  assert.equal(ensureBuiltinScenarios(store, projectScope).length, 4);
  const candidate = registerScenario(store, { ...base, key: "candidate.seed", parent_key: "parent.seed" });
  assert.equal(candidate.parent_key, "parent.seed");
  assert.equal(activateScenario(store, "candidate.seed", projectScope).status, "active");
  assert.throws(() => activateScenario(store, "missing.seed", projectScope), /not found/u);
  assert.equal(matchScenario(store, trace, { visibility: "project", project_ids: ["project:beta"] }).status, "unclassified");
});
