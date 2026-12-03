import assert from "node:assert/strict";
import test from "node:test";
import type {
  AssetRef,
  EvaluationVerdict,
  GovernanceRecord,
  JsonObject,
  ScopeEnvelope,
  SelfEvolutionStore,
} from "../core/self-evolution/types.ts";
import {
  accumulateCandidate,
  confirmedSessionCount,
  feedback,
  getRecord,
  migrateLegacyStatus,
  normalizeStatus,
  projectTransition,
  promoteProject,
  search,
} from "../core/self-evolution/governance.ts";
import {
  canaryVisible,
  feedbackGlobal,
  globalRecordId,
  promoteGlobalCurrent,
  qualifyGlobalCandidate,
  startGlobalCanary,
} from "../core/self-evolution/global.ts";

class MemoryStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();

  find(kind: string, id: string, version?: number): JsonObject | null {
    const row = this.rows.get(`${kind}:${id}`);
    if (!row || version !== undefined && Number(row.version) !== version) return null;
    return row;
  }

  create(kind: string, id: string, value: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...value, id, version: Number(value.version ?? 1) };
    this.rows.set(key, row);
    return row;
  }

  save(kind: string, id: string, value: JsonObject, version?: number): JsonObject {
    const row = { ...value, id, version: version ?? Number(value.version ?? 1) };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }

  list(kind: string, limit = 1_000, predicate?: (record: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .filter(value => !predicate || predicate(value))
      .slice(0, limit);
  }
}

function projectScope(project: string): ScopeEnvelope {
  return { visibility: "project", project_ids: [project] };
}

function asset(project: string): AssetRef {
  return { kind: "procedure", id: `asset:${project}`, version: 1, digest: `asset-digest:${project}` };
}

function contentDigest(): string {
  return `sha256:${"a".repeat(64)}`;
}

function verdictFor(record: GovernanceRecord, overrides: Partial<EvaluationVerdict> = {}): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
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
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
    ...overrides,
  };
}

function heldOutFor(record: GovernanceRecord): EvaluationVerdict {
  return verdictFor(record, {
    held_out: true,
    scope_envelope: { visibility: "global", project_ids: record.scope_envelope.project_ids },
    evidence_ref: "report:global-held-out",
    evidence_digest: `sha256:${"c".repeat(64)}`,
  });
}

function accumulate(store: MemoryStore, project: string): GovernanceRecord {
  return accumulateCandidate(store, {
    asset_kind: "procedure",
    asset_ref: asset(project),
    content_digest: contentDigest(),
    scenario_key: "coding",
    scope_envelope: projectScope(project),
    source_refs: [{ session_id: "source-session", task_id: "source-task", kind: "host_turn" }],
  });
}

function confirm(store: MemoryStore, record: GovernanceRecord, session: string, task: string, receipt: string): GovernanceRecord {
  return feedback(store, {
    candidate_id: record.id,
    asset_ref: record.asset_ref,
    receipt_id: receipt,
    session_id: session,
    task_id: task,
    turn_id: `${session}-turn`,
    evidence_ref: `evidence:${session}`,
    status: "confirmed",
    scope_envelope: record.scope_envelope,
  });
}

function makeProjectConfirmed(store: MemoryStore, project: string): GovernanceRecord {
  const record = accumulate(store, project);
  const promoted = promoteProject(store, { candidate_id: record.id, verdict: verdictFor(record) }).record;
  confirm(store, promoted, `${project}-session-1`, "task-1", `${project}-receipt-1`);
  return confirm(store, getRecord(store, record.id)!, `${project}-session-2`, "task-2", `${project}-receipt-2`);
}

test("accumulation is idempotent and stores no body", () => {
  const store = new MemoryStore();
  const first = accumulate(store, "project:alpha");
  const second = accumulate(store, "project:alpha");
  assert.equal(first.id, second.id);
  assert.equal(first.status, "candidate");
  assert.equal(first.domain, "experience");
  assert.equal(JSON.stringify(first).includes("statement"), false);
});

test("project promotion requires a complete independent verdict", () => {
  const store = new MemoryStore();
  const record = accumulate(store, "project:alpha");
  const promoted = promoteProject(store, { candidate_id: record.id, verdict: verdictFor(record) });
  assert.equal(promoted.record.status, "project_current");
  assert.equal(promoted.validation.allowed, true);

  const failedRecord = accumulate(store, "project:beta");
  const failed = promoteProject(store, {
    candidate_id: failedRecord.id,
    verdict: verdictFor(failedRecord, { evaluator_session_id: "source-session" }),
  });
  assert.equal(failed.record.status, "diagnostic");
  assert.match(failed.validation.reasons.join(" "), /independent/u);
});

test("verdict rejects wrong digest, self-evaluation, missing gates and expired contract", () => {
  const store = new MemoryStore();
  const record = accumulate(store, "project:alpha");
  for (const verdict of [
    verdictFor(record, { candidate_digest: `sha256:${"d".repeat(64)}` }),
    verdictFor(record, { verifier: "model-self-eval" }),
    verdictFor(record, { gates: { scope_leak_count: 1, unsupported_claim_rate_max: 0 } }),
    verdictFor(record, { contract_expires_at: "2020-01-01T00:00:00.000Z" }),
  ]) {
    const result = promoteProject(store, { candidate_id: record.id, verdict });
    assert.equal(result.record.status, "diagnostic");
  }
});

test("two independent confirmed uses promote to project_confirmed; duplicates do not", () => {
  const store = new MemoryStore();
  const record = accumulate(store, "project:alpha");
  const current = promoteProject(store, { candidate_id: record.id, verdict: verdictFor(record) }).record;
  const first = confirm(store, current, "session-1", "task-1", "receipt-1");
  assert.equal(first.status, "project_current");
  const duplicate = confirm(store, getRecord(store, record.id)!, "session-1", "task-1", "receipt-2");
  assert.equal(duplicate.status, "project_current");
  assert.equal(confirmedSessionCount(duplicate), 1);
  const second = confirm(store, getRecord(store, record.id)!, "session-2", "task-2", "receipt-3");
  assert.equal(second.status, "project_confirmed");
  assert.equal(confirmedSessionCount(second), 2);
});

test("feedback requires binding and removes degraded or revoked content from search", () => {
  const store = new MemoryStore();
  const candidate = accumulate(store, "project:alpha");
  const current = promoteProject(store, { candidate_id: candidate.id, verdict: verdictFor(candidate) }).record;
  assert.throws(() => feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "confirmed",
  }), /receipt_id/u);
  feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "degraded",
  });
  assert.equal(search(store, { scope_envelope: current.scope_envelope, scenario_key: "coding" }).entries.length, 0);
  feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "r2", session_id: "s2", task_id: "t2", turn_id: "u2",
    evidence_ref: "e2", status: "revoked",
  });
  assert.equal(getRecord(store, current.id)?.status, "revoked");
});

test("search is scoped, can include global, and deduplicates by digest", () => {
  const store = new MemoryStore();
  const alpha = makeProjectConfirmed(store, "project:alpha");
  const beta = makeProjectConfirmed(store, "project:beta");
  const gamma = makeProjectConfirmed(store, "project:gamma");
  const heldOut = heldOutFor(alpha);
  const candidate = qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOut, approval_ref: "approval:global" });
  startGlobalCanary(store, { candidate_id: candidate.record.id, canary_project_ids: ["project:alpha"], approval_ref: "approval:canary" });
  const alphaSearch = search(store, { scope_envelope: projectScope("project:alpha"), scenario_key: "coding", include_global: true, canary_project_ids: ["project:alpha"] });
  assert.equal(alphaSearch.entries.length, 1);
  assert.equal(alphaSearch.entries[0]?.status, "project_confirmed");
  const betaSearch = search(store, { scope_envelope: projectScope("project:beta"), scenario_key: "coding", include_global: true, canary_project_ids: ["project:alpha"] });
  assert.equal(betaSearch.entries.length, 1);
  assert.equal(betaSearch.entries[0]?.status, "project_confirmed");
  assert.equal(search(store, { scope_envelope: projectScope("project:none"), scenario_key: "coding" }).entries.length, 0);
  assert.ok(gamma.id);
});

test("global promotion enforces projects, pairs, held-out and canary; degradation is reviewable", () => {
  const store = new MemoryStore();
  const alpha = makeProjectConfirmed(store, "project:alpha");
  makeProjectConfirmed(store, "project:beta");
  makeProjectConfirmed(store, "project:gamma");
  const heldOut = heldOutFor(alpha);
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 2, held_out: heldOut, approval_ref: "a" }), /matched pairs/u);
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: { ...heldOut, held_out: false }, approval_ref: "a" }), /held_out/u);
  const candidate = qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOut, approval_ref: "approval:global" });
  assert.equal(candidate.record.status, "global_candidate");
  const canary = startGlobalCanary(store, { candidate_id: candidate.record.id, canary_project_ids: ["project:alpha"], approval_ref: "approval:canary" });
  assert.equal(canary.status, "global_canary");
  assert.throws(() => promoteGlobalCurrent(store, { candidate_id: candidate.record.id, matched_pairs: 4, canary_passed: true, approval_ref: "approval:current" }), /matched pairs/u);
  const current = promoteGlobalCurrent(store, { candidate_id: candidate.record.id, matched_pairs: 5, canary_passed: true, approval_ref: "approval:current" });
  assert.equal(current.status, "global_current");
  const degraded = feedbackGlobal(store, {
    candidate_id: current.id, status: "degraded", receipt_id: "global-receipt", session_id: "global-session",
    task_id: "global-task", turn_id: "global-turn", evidence_ref: "global-evidence",
  });
  assert.equal(degraded.status, "degraded");
  assert.match(JSON.stringify(degraded), /review_required/u);
});

test("legacy status and illegal transitions are explicit", () => {
  assert.equal(normalizeStatus("current"), "project_current");
  assert.equal(migrateLegacyStatus("current"), "diagnostic");
  assert.equal(normalizeStatus("revoked"), "revoked");
  assert.throws(() => normalizeStatus("unknown"), /unsupported/u);
  const store = new MemoryStore();
  const record = accumulate(store, "project:alpha");
  assert.throws(() => projectTransition(record, "global_current", {}), /illegal/u);
  assert.equal(getRecord(store, "missing"), null);
});

test("accumulation rejects malformed assets and promotion supports trusted external verifiers and idempotency", () => {
  const store = new MemoryStore();
  assert.throws(() => accumulateCandidate(store, {
    asset_kind: "procedure", asset_ref: { kind: "procedure", id: "", version: 1, digest: "x" },
    content_digest: contentDigest(), scenario_key: "coding", scope_envelope: projectScope("project:alpha"),
  }), /asset_ref/u);
  const record = accumulate(store, "project:alpha");
  const external = verdictFor(record, { verifier: "external:trusted", held_out: false });
  const promoted = promoteProject(store, { candidate_id: record.id, verdict: external, trustedVerifiers: ["external:trusted"] });
  assert.equal(promoted.record.status, "project_current");
  const idempotent = promoteProject(store, { candidate_id: record.id, verdict: external, trustedVerifiers: ["external:trusted"] });
  assert.equal(idempotent.idempotent, true);
  assert.equal(promoteProject(store, { candidate_id: record.id, verdict: verdictFor(record, { verifier: "external:untrusted" }), trustedVerifiers: ["external:trusted"] }).validation.allowed, false);
});

test("feedback rejects missing or mismatched bindings and handles revoked/global statuses", () => {
  const store = new MemoryStore();
  const candidate = accumulate(store, "project:alpha");
  assert.throws(() => feedback(store, {
    candidate_id: candidate.id, asset_ref: candidate.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "confirmed",
  }), /reusable/u);
  assert.throws(() => feedback(store, {
    candidate_id: candidate.id, asset_ref: candidate.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "degraded", scope_envelope: projectScope("project:other"),
  }), /scope/u);
  assert.throws(() => feedback(store, {
    candidate_id: candidate.id, asset_ref: candidate.asset_ref, receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "degraded", scope_envelope: { visibility: "global" },
  }), /scope/u);
  const current = promoteProject(store, { candidate_id: candidate.id, verdict: verdictFor(candidate) }).record;
  const viaAsset = feedback(store, {
    asset_ref: current.asset_ref, receipt_id: "asset-r", session_id: "asset-s", task_id: "asset-t", turn_id: "asset-u",
    evidence_ref: "asset-e", status: "confirmed",
  });
  assert.equal(viaAsset.status, "project_current");
  const revoked = feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "revoke", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "revoked",
  });
  assert.equal(revoked.status, "revoked");
  assert.equal(feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "revoke", session_id: "s", task_id: "t", turn_id: "u",
    evidence_ref: "e", status: "revoked",
  }).status, "revoked");
  assert.throws(() => feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "again", session_id: "s2", task_id: "t2", turn_id: "u2",
    evidence_ref: "e2", status: "confirmed",
  }), /revoked/u);
});

test("search handles empty inputs, global visibility and receipts", async () => {
  const store = new MemoryStore();
  const record = makeProjectConfirmed(store, "project:alpha");
  const empty = search(store, { scope_envelope: projectScope("project:alpha"), scenario_key: "", include_global: true });
  assert.equal(empty.entries.length, 0);
  assert.equal(search(store, { scope_envelope: projectScope("project:alpha"), scenario_key: "coding", limit: 0 }).entries.length, 0);
  const projectOnly = search(store, { scope_envelope: projectScope("project:alpha"), scenario_key: "coding" });
  assert.equal(projectOnly.entries[0]?.status, "project_confirmed");
  assert.equal(projectOnly.entries[0]?.id, record.id);
  const receipt = (await import("../core/self-evolution/governance.ts")).receiptFromRecords([record], projectScope("project:alpha"), "coding");
  assert.equal(receipt.entries[0]?.id, record.id);
});

test("global guards reject missing fields, insufficient projects/sessions, bad canaries and non-promotable records", () => {
  const store = new MemoryStore();
  const alpha = makeProjectConfirmed(store, "project:alpha");
  const heldOut = heldOutFor(alpha);
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: "", matched_pairs: 3, held_out: heldOut, approval_ref: "a" }), /content_digest/u);
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOut, approval_ref: "" }), /approval_ref/u);
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOut, approval_ref: "a" }), /project scopes/u);
  for (const project of ["project:beta", "project:gamma"]) {
    const record = accumulate(store, project);
    store.save("self_evolution_governance", record.id, { ...record, status: "project_confirmed", feedback: [{ status: "confirmed", session_id: "one", task_id: "one" }] });
  }
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOut, approval_ref: "a" }), /independent confirmed sessions/u);
  assert.throws(() => startGlobalCanary(store, { candidate_id: "missing", canary_project_ids: ["project:alpha"], approval_ref: "a" }), /not found/u);
});

test("global candidate is idempotent, canary controls visibility, and failed canary/current guards fail closed", () => {
  const store = new MemoryStore();
  const alpha = makeProjectConfirmed(store, "project:alpha");
  makeProjectConfirmed(store, "project:beta");
  makeProjectConfirmed(store, "project:gamma");
  const candidate = qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOutFor(alpha), approval_ref: "a" });
  const again = qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOutFor(alpha), approval_ref: "a" });
  assert.equal(again.idempotent, true);
  assert.throws(() => startGlobalCanary(store, { candidate_id: candidate.record.id, canary_project_ids: [], approval_ref: "a" }), /must not be empty/u);
  assert.throws(() => startGlobalCanary(store, { candidate_id: candidate.record.id, canary_project_ids: ["project:alpha"], approval_ref: "" }), /approval_ref/u);
  const canary = startGlobalCanary(store, { candidate_id: candidate.record.id, canary_project_ids: ["project:alpha"], approval_ref: "a" });
  assert.equal(canaryVisible(canary, "project:alpha"), true);
  assert.equal(canaryVisible(canary, "project:beta"), false);
  assert.throws(() => promoteGlobalCurrent(store, { candidate_id: candidate.record.id, matched_pairs: 5, canary_passed: false, approval_ref: "a" }), /canary/u);
  assert.throws(() => promoteGlobalCurrent(store, { candidate_id: candidate.record.id, matched_pairs: 5, canary_passed: true, approval_ref: "" }), /approval_ref/u);
  const current = promoteGlobalCurrent(store, { candidate_id: candidate.record.id, matched_pairs: 5, canary_passed: true, approval_ref: "a" });
  assert.equal(canaryVisible(current, "project:beta"), true);
  assert.equal(feedback(store, {
    candidate_id: current.id, asset_ref: current.asset_ref, receipt_id: "global-confirm", session_id: "global-session",
    task_id: "global-task", turn_id: "global-turn", evidence_ref: "global-evidence", status: "confirmed",
    scope_envelope: { visibility: "global" },
  }).status, "global_current");
  assert.equal(search(store, { scope_envelope: projectScope("project:alpha"), scenario_key: "coding", include_global: false }).entries[0]?.status, "project_confirmed");
  assert.equal(search(store, { scope_envelope: projectScope("project:unknown"), scenario_key: "coding", include_global: true }).entries[0]?.status, "global_current");
});

test("global feedback rejects malformed input and preserves review history", () => {
  const store = new MemoryStore();
  const alpha = makeProjectConfirmed(store, "project:alpha");
  makeProjectConfirmed(store, "project:beta");
  makeProjectConfirmed(store, "project:gamma");
  const candidate = qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOutFor(alpha), approval_ref: "a" });
  assert.throws(() => feedbackGlobal(store, {
    candidate_id: candidate.record.id, status: "degraded", receipt_id: "", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e",
  }), /receipt_id/u);
  assert.throws(() => feedbackGlobal(store, {
    candidate_id: candidate.record.id, status: "degraded", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e",
  }), /global_canary/u);
  startGlobalCanary(store, { candidate_id: candidate.record.id, canary_project_ids: ["project:alpha"], approval_ref: "a" });
  const degraded = feedbackGlobal(store, {
    candidate_id: candidate.record.id, status: "degraded", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e",
  });
  assert.equal(degraded.status, "degraded");
  assert.ok(degraded.history.some(item => item.review_required === true));
});

test("global qualification rejects an existing non-promotable global record", () => {
  const store = new MemoryStore();
  const alpha = makeProjectConfirmed(store, "project:alpha");
  makeProjectConfirmed(store, "project:beta");
  makeProjectConfirmed(store, "project:gamma");
  const id = globalRecordId(contentDigest());
  const source = getRecord(store, alpha.id)!;
  store.save("self_evolution_governance", id, {
    ...source, id, status: "degraded", scope_envelope: { visibility: "global", project_ids: ["project:alpha", "project:beta", "project:gamma"] },
  });
  assert.throws(() => qualifyGlobalCandidate(store, { content_digest: contentDigest(), matched_pairs: 3, held_out: heldOutFor(alpha), approval_ref: "a" }), /non-promotable/u);
});

test("verdict source-only branches, invalid scopes and trusted external verifier branches are covered", async () => {
  const store = new MemoryStore();
  const sessionOnly = accumulateCandidate(store, {
    asset_kind: "fact", asset_ref: asset("project:s"), content_digest: contentDigest(), scenario_key: "coding",
    scope_envelope: projectScope("project:s"), source_refs: [{ session_id: "source-only" }],
  });
  const taskOnly = accumulateCandidate(store, {
    asset_kind: "fact", asset_ref: asset("project:t"), content_digest: contentDigest(), scenario_key: "coding",
    scope_envelope: projectScope("project:t"), source_refs: [{ task_id: "task-only" }],
  });
  const noSource = accumulateCandidate(store, {
    asset_kind: "fact", asset_ref: asset("project:n"), content_digest: contentDigest(), scenario_key: "coding",
    scope_envelope: projectScope("project:n"),
  });
  assert.equal(promoteProject(store, { candidate_id: sessionOnly.id, verdict: verdictFor(sessionOnly, { source_session_id: "", source_task_id: "" }) }).validation.allowed, false);
  assert.equal(promoteProject(store, { candidate_id: taskOnly.id, verdict: verdictFor(taskOnly, { source_session_id: "", source_task_id: "" }) }).validation.allowed, false);
  assert.equal(promoteProject(store, { candidate_id: noSource.id, verdict: { ...verdictFor(noSource), source_session_id: "", source_task_id: "" } }).validation.allowed, false);
  const record = accumulate(store, "project:valid");
  const invalidScope = verdictFor(record, { scope_envelope: { visibility: "global" } });
  assert.equal(promoteProject(store, { candidate_id: record.id, verdict: invalidScope }).validation.allowed, false);
  const { validateVerdict } = await import("../core/self-evolution/verdict.ts");
  assert.equal(validateVerdict(verdictFor(record, { verifier: "external:trusted" }), { candidate: record, target: "project", trustedVerifiers: ["external:trusted"] }).allowed, true);
  assert.equal(validateVerdict(verdictFor(record, { verifier: "external:other" }), { candidate: record, target: "project", trustedVerifiers: ["external:trusted"] }).allowed, false);
  assert.equal(validateVerdict({ ...verdictFor(record), gates: undefined }, { candidate: record, target: "project" }).allowed, false);
  assert.equal(validateVerdict({ ...verdictFor(record), gates: { scope_leak_count: 0, unsupported_claim_rate_max: 1 } }, { candidate: record, target: "project" }).allowed, false);
  assert.equal(validateVerdict({ ...verdictFor(record, { held_out: true }), scope_envelope: { visibility: "project", project_ids: ["project:valid"] } }, { candidate: record, target: "global" }).allowed, false);
});

test("verdict rejects every incomplete proof field", async () => {
  const store = new MemoryStore();
  const record = accumulate(store, "project:valid");
  const { validateVerdict } = await import("../core/self-evolution/verdict.ts");
  const cases = [
    verdictFor(record, { verified: false }),
    verdictFor(record, { report_passed: false }),
    verdictFor(record, { candidate_version: 2 }),
    verdictFor(record, { contract_id: "" }),
    verdictFor(record, { contract_version: "bad" }),
    verdictFor(record, { evidence_ref: "" }),
    verdictFor(record, { evidence_digest: "bad" }),
    verdictFor(record, { evaluated_at: "bad" }),
    verdictFor(record, { evaluator_session_id: "", evaluator_task_id: "" }),
    verdictFor(record, { source_session_id: "", source_task_id: "" }),
    verdictFor(record, { scope_envelope: { visibility: "global" } }),
  ];
  for (const value of cases) assert.equal(validateVerdict(value, { candidate: record, target: "project" }).allowed, false);
});

test("feedback supports an exact device-scope record without widening visibility", () => {
  const store = new MemoryStore();
  const server = accumulateCandidate(store, {
    asset_kind: "note",
    asset_ref: { kind: "note", id: "note:device", version: 1, digest: "note-digest" },
    content_digest: `sha256:${"e".repeat(64)}`,
    scenario_key: "diagnostic",
    scope_envelope: { visibility: "device", device_ids: ["device:prod-01"] },
    source_refs: [{ session_id: "source-session", task_id: "source-task" }],
  });
  const revoked = feedback(store, {
    candidate_id: server.id, asset_ref: server.asset_ref, receipt_id: "device-receipt", session_id: "device-session",
    task_id: "device-task", turn_id: "device-turn", evidence_ref: "device-evidence", status: "revoked",
    scope_envelope: { visibility: "device", device_ids: ["device:prod-01"] },
  });
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.scope_envelope.visibility, "device");
});
