import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { FileGovernanceStore, globalGovernancePath, projectGovernancePath } from "../core/self-evolution/storage.ts";
import { accumulateCandidate, operatorDecision, revokeRecord, search } from "../core/self-evolution/governance.ts";
import { qualifyGlobalCandidate, startGlobalCanary, promoteGlobalCurrent } from "../core/self-evolution/global.ts";
import { activateGlobal, projectGlobalPolicy } from "../core/self-evolution/activation.ts";
import { recordUse } from "../core/self-evolution/use-ledger.ts";
import {
  clearSelfEvolutionContextCache, createSelfEvolutionToolHandlers, selfEvolutionActivation, selfEvolutionLookup,
  selfEvolutionLookupForContext, selfEvolutionNotes, selfEvolutionPromoteGlobal, selfEvolutionPromoteProject, selfEvolutionRecord,
  selfEvolutionScenario, selfEvolutionStatus, selfEvolutionUse, selfEvolutionWorldModel,
} from "../core/self-evolution/tools.ts";
import type { GovernanceRecord, ScopeEnvelope } from "../core/self-evolution/types.ts";

const binding = `${"a".repeat(32)}.${"b".repeat(32)}`;
const scope: ScopeEnvelope = { visibility: "project", project_ids: ["project:coverage"] };

function recordFor(id = "record:coverage"): GovernanceRecord {
  return {
    id, asset_kind: "rule", asset_ref: { kind: "artifact", id: `artifact:${id}`, version: 1, digest: `sha256:${"d".repeat(64)}` },
    content_digest: `sha256:${"d".repeat(64)}`, scenario_key: "general", domain: "knowledge", scope_envelope: scope,
    status: "candidate", version: 1, source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
    created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
  };
}

test("tools optional branches: binding, scope aliases, asset kinds and derived scenarios", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-tools-optional-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { project_id: "project:alias" } };
  try {
    assert.throws(() => selfEvolutionRecord(paths, { ...base, project_binding: "bad", content_digest: "sha256:x", scenario_key: "x" }), /key and secret/u);
    assert.throws(() => selfEvolutionRecord(paths, { ...base, project_binding: "short.short", content_digest: "sha256:x", scenario_key: "x" }), /project_binding is invalid/u);
    assert.throws(() => selfEvolutionRecord(paths, { project_binding: binding, project_root: project, scope: {}, content_digest: "sha256:x", scenario_key: "x" }), /canonical project scope/u);
    assert.throws(() => selfEvolutionLookup(paths, { evolution_binding_verified: true }), /canonical project scope/u);
    const aliased = selfEvolutionRecord(paths, { ...base, asset_kind: "unknown", content_digest: "sha256:alias", scenario_key: "alias" });
    assert.equal((aliased.record as { asset_kind: string }).asset_kind, "fact");
    const acceptance = selfEvolutionRecord(paths, { ...base, scope: { id: "project:alias" }, task_trace: {
      goal: "check", source_kind: "tool_trace", steps: [{ kind: "ui_action", name: "click", outcome: "passed" }], artifacts: [],
      verifier: { kind: "page_assertion", outcome: "passed" }, user_corrections: [], approvals: [],
      scope, session_id: "s1", task_id: "t1",
    } });
    assert.equal((acceptance.record as { scenario_key: string }).scenario_key, "acceptance");
    const diagnostic = selfEvolutionRecord(paths, { ...base, scope: { id: "project:alias" }, task_trace: {
      goal: "broken", source_kind: "failure", steps: [], artifacts: [], verifier: { kind: "external", outcome: "failed" },
      user_corrections: [], approvals: [], scope, session_id: "s2", task_id: "t2",
    } });
    assert.equal((diagnostic.record as { scenario_key: string }).scenario_key, "diagnostic");
    const browser = selfEvolutionRecord(paths, { ...base, scope: { id: "project:alias" }, task_trace: {
      goal: "open", source_kind: "tool_trace", steps: [{ kind: "tool", name: "browser_open", outcome: "passed" }], artifacts: [],
      verifier: { kind: "external", outcome: "passed" }, user_corrections: [], approvals: [], scope, session_id: "s3", task_id: "t3",
    } });
    assert.equal((browser.record as { scenario_key: string }).scenario_key, "browser_operation");
    const trusted = selfEvolutionRecord(paths, { ...base, scope: { id: "project:alias" }, asset_kind: "rule", content_digest: `sha256:${"e".repeat(64)}`, scenario_key: "trusted" });
    const trustedRecord = trusted.record as { id: string; content_digest: string; version: number };
    const verdict = {
      schema_version: "craft.self-evolution.verdict.v1", candidate_id: trustedRecord.id, candidate_digest: trustedRecord.content_digest,
      candidate_version: trustedRecord.version, contract_id: "contract:coverage", contract_version: "craft.self-evolution.contract.v1",
      verifier: "external:coverage", verified: true, report_passed: true, evidence_ref: "report:coverage",
      evidence_digest: `sha256:${"f".repeat(64)}`, evaluated_at: "2026-11-29T00:00:00.000Z",
      evaluator_session_id: "eval-session", evaluator_task_id: "eval-task", source_session_id: "source-session", source_task_id: "source-task",
      held_out: false, scope_envelope: { visibility: "project", project_ids: ["project:alias"] },
      gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
    };
    assert.equal(selfEvolutionPromoteProject(paths, { ...base, scope: { id: "project:alias" }, candidate_id: trustedRecord.id, verdict, trusted_verifiers: ["external:coverage"] }).status as string, "project_current");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("tools optional branches: cache eviction, global id aliases, world and note defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-tools-optional2-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { id: "project:coverage" } };
  try {
    new FileGovernanceStore({ filePath: projectGovernancePath(paths, project) }).save("dummy", "dummy", { value: true });
    clearSelfEvolutionContextCache();
    for (let index = 0; index < 130; index += 1) selfEvolutionLookupForContext(paths, { ...base, scenario_key: `scenario-${index}` });
    assert.equal(selfEvolutionLookupForContext(paths, { ...base }).entries.length, 0);
    assert.equal(selfEvolutionLookupForContext(paths, { project_root: project }).entries.length, 0);
    assert.equal(selfEvolutionLookupForContext(paths, { ...base, scenario_key: "scenario-1" }), selfEvolutionLookupForContext(paths, { ...base, scenario_key: "scenario-1" }));

    const global = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    const candidate = { ...recordFor("global:coverage"), status: "global_candidate", scope_envelope: { visibility: "global" as const } };
    global.create("self_evolution_governance", candidate.id, candidate as never);
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, action: "canary", id: candidate.id, canary_project_ids: ["project:coverage"] }), /approval_ref/u);
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, action: "canary", id: candidate.id, canary_project_ids: ["project:coverage"], approval_signature: { approver: "x" } }), /signature|approval/u);
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, action: "qualify", content_digest: "sha256:x", matched_pairs: 3, held_out: {}, approval_signature: { approver: "x" } }), /approval|signature/u);
    const canary = selfEvolutionPromoteGlobal(paths, { ...base, action: "canary", id: candidate.id, canary_project_ids: ["project:coverage"], approval_ref: "approval:canary" });
    assert.equal(canary.status as string, "global_canary");
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, action: "current", id: candidate.id, matched_pairs: 5, canary_passed: true }), /approval_ref/u);
    assert.equal(selfEvolutionPromoteGlobal(paths, { ...base, action: "current", id: candidate.id, matched_pairs: 5, canary_passed: true, approval_ref: "approval:current" }).status as string, "global_current");
    assert.equal(selfEvolutionPromoteGlobal(paths, { ...base, action: "feedback", id: candidate.id, status: "revoked", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" }).status as string, "revoked");
    assert.ok(selfEvolutionPromoteGlobal(paths, { ...base, action: "rollback", id: candidate.id }) as object);

    const system = selfEvolutionWorldModel(paths, { ...base, action: "register", kind: "system", name: "coverage" });
    selfEvolutionWorldModel(paths, { ...base, action: "confirm", id: system.id, evidence_refs: ["e"] });
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "activate", id: system.id, evidence_refs: ["e"] }).status, "active");
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "revoke", id: system.id, evidence_refs: ["e"] }).status, "revoked");
    const relation = selfEvolutionWorldModel(paths, { ...base, action: "link", from: system.id, to: system.id, kind: "accesses", evidence_refs: [] });
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "revoke_relation", id: relation.id, evidence_refs: ["e"] }).status, "revoked");
    assert.throws(() => selfEvolutionWorldModel(paths, { ...base, action: "bogus" }), /unsupported World action/u);
    assert.equal(selfEvolutionScenario(paths, { ...base, action: "get", key: "missing" }), null);
    assert.throws(() => selfEvolutionScenario(paths, { ...base, action: "bogus" }), /unsupported scenario action/u);
    const note = selfEvolutionNotes(paths, { ...base, action: "create", subject_type: "page", subject_ref: "page:1", text: "owner" });
    assert.equal(selfEvolutionNotes(paths, { ...base, action: "revoke", id: (note as { id: string }).id }).status, "revoked");
    const secondNote = selfEvolutionNotes(paths, { ...base, action: "create", subject_type: "page", subject_ref: "page:2", text: "owner" });
    assert.equal(selfEvolutionNotes(paths, { ...base, action: "revoke", id: (secondNote as { id: string }).id, reason: "stale" }).status, "revoked");
    assert.throws(() => selfEvolutionNotes(paths, { ...base, action: "bogus" }), /unsupported note action/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("governance and global defensive branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-gov-defensive-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const record = accumulateCandidate(store, { asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:r", version: 1, digest: "sha256:r" }, content_digest: "sha256:r", scenario_key: "general", scope_envelope: scope });
    assert.equal(revokeRecord(store, { id: record.id, reason: "first" }).status, "revoked");
    assert.equal(revokeRecord(store, { id: record.id, reason: "again" }).status, "revoked");
    assert.equal(operatorDecision(store, { id: record.id, decision: "revoked" }).status, "revoked");
    assert.throws(() => operatorDecision(store, { id: "", decision: "confirmed" }), /candidate id/u);
    assert.throws(() => operatorDecision(store, { id: "missing", decision: "rejected", reason: "no" }), /not found/u);
    assert.throws(() => operatorDecision(store, { id: "missing", decision: "rejected" }), /rejection reason/u);
    const second = accumulateCandidate(store, { asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:s", version: 1, digest: "sha256:s" }, content_digest: "sha256:s", scenario_key: "general", scope_envelope: scope });
    assert.equal(operatorDecision(store, { id: second.id, decision: "confirmed" }).review_status, "resolved");
    assert.equal(operatorDecision(store, { id: second.id, decision: "confirmed" }).id, second.id);
    store.save("self_evolution_governance", second.id, { ...store.find("self_evolution_governance", second.id), status: "project_current" }, 2);
    assert.equal(operatorDecision(store, { id: second.id, decision: "rejected", reason: "no" }).status, "degraded");
    const searchReceipt = search(store, { scope_envelope: scope, scenario_key: "general", scenario_keys: ["general"], subject_refs: [], canary_project_ids: [] });
    assert.ok(Array.isArray(searchReceipt.entries));
    const raw = { ...recordFor("raw:no-subject"), status: "project_current", subject_refs: undefined, scenario_keys: undefined };
    store.create("self_evolution_governance", raw.id, raw as never);
    assert.equal(search(store, { scope_envelope: scope, scenario_key: "general", scenario_keys: ["alternate"], subject_refs: ["page:x"] }).entries.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("search ranks historical effect evidence ahead of recency", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-effect-ranking-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const create = (digest: string, now: string): GovernanceRecord => {
      const record = accumulateCandidate(store, { asset_kind: "rule", asset_ref: { kind: "artifact", id: `artifact:${digest}`, version: 1, digest: `sha256:${digest}` }, content_digest: `sha256:${digest}`, scenario_key: "general", scope_envelope: scope, now });
      return store.save("self_evolution_governance", record.id, { ...record, status: "project_current" }, record.version) as unknown as GovernanceRecord;
    };
    const proven = create("a".repeat(64), "2026-01-01T00:00:00.000Z");
    create("b".repeat(64), "2026-02-01T00:00:00.000Z");
    recordUse(store, { record_id: proven.id, receipt_id: "r", session_id: "s", task_id: "t", stage: "outcome", outcome: "pass", at: "2026-02-01T00:00:00.000Z" });
    assert.equal(search(store, { scope_envelope: scope, scenario_key: "general" }).entries[0]?.id, proven.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("activation and global qualification defaults fail closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-activation-default-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { id: "project:coverage" } };
  try {
    const global = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    assert.throws(() => qualifyGlobalCandidate(global, { content_digest: "sha256:x", matched_pairs: 3, held_out: {} as never, approval_signature: { approver: "x" } as never, now: "2026-11-29T01:00:00.000Z" } as never), /approval|signature|scope/u);
    assert.throws(() => qualifyGlobalCandidate(global, { content_digest: "sha256:x", matched_pairs: 3, held_out: {} as never, approval_ref: undefined, now: "2026-11-29T01:00:00.000Z" } as never), /approval_ref/u);
        const candidate = { ...recordFor("global:default"), status: "global_candidate", scope_envelope: { visibility: "global" as const } };
    global.create("self_evolution_governance", candidate.id, candidate as never);
    assert.throws(() => startGlobalCanary(global, { candidate_id: candidate.id, canary_project_ids: ["project:coverage"] } as never), /approval_ref/u);
    global.save("self_evolution_governance", candidate.id, { ...candidate, status: "global_canary" }, 1);
    assert.throws(() => promoteGlobalCurrent(global, { candidate_id: candidate.id, matched_pairs: 5, canary_passed: true } as never), /approval_ref/u);
    assert.deepEqual(selfEvolutionActivation(paths, base), {});
    global.create("self_evolution_governance", "global:active", { ...recordFor("global:active"), status: "global_current", scope_envelope: { visibility: "global" } } as never);
    activateGlobal(global, { ...recordFor("global:active"), status: "global_current", scope_envelope: { visibility: "global" } } as never, "approval");
    assert.equal((selfEvolutionActivation(paths, base) as { id: string }).id, "current");
    assert.equal((selfEvolutionActivation(paths, { ...base, action: "get_policy", project_id: "p" }) as { project_id: string }).project_id, "p");
    assert.equal((selfEvolutionActivation(paths, { ...base, action: "policy", project_id: "p", allow_global: true, allowed_domains: ["knowledge"] }) as { allow_global: boolean }).allow_global, true);
    assert.equal((selfEvolutionUse(paths, { ...base, action: "rec" }) as { confirmed: boolean }).confirmed, false);
    global.create("self_evolution_project_global_policy", "array", ["x"] as never);
    assert.deepEqual(projectGlobalPolicy(global, "array").allowed_domains, []);
    const handlers = createSelfEvolutionToolHandlers(paths);
    assert.equal(typeof handlers.craft_self_evolution_status, "function");
    selfEvolutionStatus(paths, base);
    selfEvolutionLookup(paths, { ...base, scenario_key: "general" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
