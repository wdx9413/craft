import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import {
  createSelfEvolutionToolHandlers,
  selfEvolutionLookup,
  selfEvolutionLookupForContext,
  selfEvolutionNotes,
  selfEvolutionPromoteGlobal,
  selfEvolutionPromoteProject,
  selfEvolutionRecord,
  selfEvolutionScenario,
  selfEvolutionStatus,
  selfEvolutionWorldModel,
  serializeReceipt,
} from "../core/self-evolution/tools.ts";
import { globalGovernancePath } from "../core/self-evolution/storage.ts";
import { FileGovernanceStore } from "../core/self-evolution/storage.ts";

const binding = `${"a".repeat(32)}.${"b".repeat(32)}`;

function verdictFor(record: { id: string; content_digest: string; version: number; scope_envelope: unknown }): Record<string, unknown> {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:branch",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:branch",
    evidence_digest: `sha256:${"c".repeat(64)}`,
    evaluated_at: "2026-11-28T00:00:00.000Z",
    evaluator_session_id: "eval-session",
    evaluator_task_id: "eval-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

test("record covers explicit asset kinds, fallback refs and required input errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-tool-branches-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { id: "project:branch" } };
  try {
    for (const [kind, expected] of [["decision", "decision"], ["memory", "preference"], ["experience", "procedure"], ["notes", "note"]] as const) {
      const result = selfEvolutionRecord(paths, { ...base, asset_kind: kind, content_digest: `sha256:${kind}`, scenario_key: "branch" });
      assert.equal((result.record as { asset_kind: string }).asset_kind, expected);
    }
    const explicit = selfEvolutionRecord(paths, {
      ...base,
      asset_ref: { kind: "artifact", id: "artifact:one", digest: "sha256:one", version: 2 },
      content_digest: "sha256:explicit",
      scenario_key: "branch",
      source_refs: [{ kind: "task_trace" }, "invalid", []],
    });
    assert.equal((explicit.record as { asset_ref: { id: string } }).asset_ref.id, "artifact:one");
    assert.throws(() => selfEvolutionRecord(paths, { ...base, asset_ref: { id: "", digest: "", version: 0 }, content_digest: "sha256:fallback", scenario_key: "branch" }), /asset_ref/u);
    assert.throws(() => selfEvolutionRecord(paths, { ...base, scenario_key: "branch" }), /content_digest/u);
    assert.throws(() => selfEvolutionRecord(paths, { ...base, content_digest: "sha256:no-scenario" }), /scenario_key/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("promotion, status and global actions cover every branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-tool-branches-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { id: "project:branch" } };
  try {
    const captured = selfEvolutionRecord(paths, { ...base, asset_kind: "rule", content_digest: "sha256:rule", scenario_key: "branch" });
    const candidate = captured.record as { id: string; content_digest: string; version: number; scope_envelope: unknown };
    const promoted = selfEvolutionPromoteProject(paths, { ...base, candidate_id: candidate.id, verdict: verdictFor(candidate) });
    assert.equal(promoted.id, candidate.id);
    assert.equal(promoted.status, "project_current");
    const status = selfEvolutionStatus(paths, base);
    assert.equal(status.project_total, 1);
    assert.equal(status.content_stored, false);

    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, action: "qualify", content_digest: "" }), /content_digest/u);
    assert.throws(() => selfEvolutionPromoteGlobal(paths, { ...base, action: "unknown" }), /unsupported global action/u);

    const global = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    const globalCandidate = {
      id: "global:branch",
      asset_kind: "procedure",
      asset_ref: { kind: "procedure", id: "asset:global", version: 1, digest: "sha256:global" },
      content_digest: "sha256:global",
      scenario_key: "branch",
      domain: "experience",
      scope_envelope: { visibility: "global", project_ids: ["project:branch"] },
      status: "global_candidate",
      version: 1,
      source_refs: [],
      evidence_refs: [],
      evaluation_refs: [],
      promotion_refs: [],
      history: [],
      feedback: [],
      created_at: "2026-11-28T00:00:00.000Z",
      updated_at: "2026-11-28T00:00:00.000Z",
    };
    global.create("self_evolution_governance", globalCandidate.id, globalCandidate);
    const canary = selfEvolutionPromoteGlobal(paths, { ...base, action: "canary", candidate_id: globalCandidate.id, canary_project_ids: ["project:branch"], approval_ref: "approval:canary" });
    assert.equal(canary.status, "global_canary");
    const current = selfEvolutionPromoteGlobal(paths, { ...base, action: "current", candidate_id: globalCandidate.id, matched_pairs: 5, canary_passed: true, approval_ref: "approval:current" });
    assert.equal(current.status, "global_current");
    const feedback = selfEvolutionPromoteGlobal(paths, { ...base, action: "feedback", candidate_id: globalCandidate.id, status: "degraded", receipt_id: "r", session_id: "s", task_id: "t", turn_id: "u", evidence_ref: "e" });
    assert.equal(feedback.status, "degraded");
    const rollback = selfEvolutionPromoteGlobal(paths, { ...base, action: "rollback", candidate_id: globalCandidate.id }) as { rollback: { status: string } };
    assert.equal(rollback.rollback.status, "global_current");
    const restored = selfEvolutionPromoteGlobal(paths, { ...base, action: "restore", candidate_id: globalCandidate.id });
    assert.equal(restored.status, "global_current");
    assert.equal((selfEvolutionStatus(paths, base).global_total as number) >= 1, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lookup includes global refs only when requested and deduplicates by digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-tool-branches-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { id: "project:branch" } };
  try {
    const captured = selfEvolutionRecord(paths, { ...base, asset_kind: "rule", content_digest: "sha256:lookup", scenario_key: "branch" });
    const candidate = captured.record as { id: string; content_digest: string; version: number; scope_envelope: unknown };
    selfEvolutionPromoteProject(paths, { ...base, candidate_id: candidate.id, verdict: verdictFor(candidate) });
    const local = selfEvolutionLookup(paths, { ...base, scenario_key: "branch" });
    assert.equal((local.entries as unknown[]).length, 1);
    const withGlobal = selfEvolutionLookup(paths, { ...base, scenario_key: "branch", include_global: true, limit: 999 });
    assert.equal((withGlobal.entries as unknown[]).length, 1);
    const global = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    global.create("self_evolution_governance", "global:lookup", {
      id: "global:lookup",
      asset_kind: "rule",
      asset_ref: { kind: "rule", id: "asset:global-lookup", version: 1, digest: "sha256:global-lookup" },
      content_digest: "sha256:global-lookup",
      scenario_key: "branch",
      domain: "knowledge",
      scope_envelope: { visibility: "global", project_ids: ["project:branch"] },
      status: "global_current",
      version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-28T00:00:00.000Z", updated_at: "2026-11-28T00:00:00.000Z",
    });
    const withGlobalEntry = selfEvolutionLookup(paths, { ...base, scenario_key: "branch", include_global: true, limit: 999 });
    assert.equal((withGlobalEntry.entries as unknown[]).length, 2);
    assert.equal((selfEvolutionLookupForContext(paths, { project_root: project, scope: { id: "project:branch" }, scenario_key: "branch" }) as unknown as { entries: unknown[] }).entries.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("world model, scenario, notes and handler map cover every action", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-tool-branches-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { id: "project:branch" } };
  try {
    const system = selfEvolutionWorldModel(paths, { ...base, action: "register", kind: "system", name: "billing" });
    const another = selfEvolutionWorldModel(paths, { ...base, action: "register", kind: "system", name: "crm" });
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "get", id: system.id }).id, system.id);
    const confirmed = selfEvolutionWorldModel(paths, { ...base, action: "confirm", id: system.id, evidence_refs: ["evidence:1"], activate: true });
    assert.equal(confirmed.status, "active");
    const revoked = selfEvolutionWorldModel(paths, { ...base, action: "revoke", id: system.id, evidence_refs: ["evidence:revoke"], reason: "superseded" });
    assert.equal(revoked.status, "revoked");
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "resolve", query: "billing" }), null);
    const restored = selfEvolutionWorldModel(paths, { ...base, action: "rollback", id: system.id, target_version: confirmed.version, evidence_refs: ["evidence:rollback"] });
    assert.equal(restored.status, "active");
    const linked = selfEvolutionWorldModel(paths, { ...base, action: "link", from: system.id, to: another.id, kind: "accesses", evidence_refs: [] });
    assert.equal(linked.kind, "accesses");
    const revokedRelation = selfEvolutionWorldModel(paths, { ...base, action: "revoke_relation", id: linked.id, evidence_refs: ["evidence:rel"], reason: "stale" });
    assert.equal(revokedRelation.status, "revoked");
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "restore_relation", id: linked.id, evidence_refs: ["evidence:rel2"] }).status, "active");
    const merged = selfEvolutionWorldModel(paths, { ...base, action: "merge", from: another.id, to: system.id, evidence_refs: ["evidence:merge"] });
    assert.equal((merged.source as { status: string }).status, "merged");
    assert.equal((selfEvolutionWorldModel(paths, { ...base, action: "list" }).entities as unknown[]).length, 2);
    assert.equal(selfEvolutionWorldModel(paths, { ...base, action: "resolve", query: "billing" }).id, system.id);

    const scenario = selfEvolutionScenario(paths, { ...base, action: "register", key: "branch.scenario", domain_hint: "experience",
      selectors: { asset_kind: ["procedure"] }, applies_when: "when", excludes: "not", reuse_form: "procedure", verification: "external" });
    selfEvolutionScenario(paths, { ...base, action: "activate", key: scenario.key });
    assert.equal(selfEvolutionScenario(paths, { ...base, action: "get", key: scenario.key }).key, scenario.key);
    const trace = { goal: "g", source_kind: "tool_trace", scope: { visibility: "project", project_ids: ["project:branch"] },
      session_id: "s", task_id: "t", steps: [{ kind: "tool", name: "browser", outcome: "passed" }], artifacts: [],
      verifier: { kind: "test", outcome: "passed" } };
    assert.equal(selfEvolutionScenario(paths, { ...base, action: "match", task_trace: trace }).status, "matched");
    assert.equal((selfEvolutionScenario(paths, { ...base, action: "list" }).scenarios as unknown[]).length >= 1, true);
    assert.equal(selfEvolutionScenario(paths, { ...base, action: "retire", key: scenario.key }).status, "retired");
    assert.equal((selfEvolutionScenario(paths, { ...base, action: "seed", target_scope: "global" }).scenarios as unknown[]).length, 4);
    const globalScenario = selfEvolutionScenario(paths, { ...base, action: "register", target_scope: "global", key: "global.scenario",
      domain_hint: "knowledge", selectors: { asset_kind: ["decision"] }, applies_when: "when", excludes: "not",
      reuse_form: "guideline", verification: "user_confirmed" });
    assert.equal(globalScenario.key, "global.scenario");
    assert.equal((selfEvolutionScenario(paths, { ...base, action: "list", target_scope: "global" }).scenarios as unknown[]).length, 5);

    const note = selfEvolutionNotes(paths, { ...base, action: "create", subject_type: "page", subject_ref: "page:1", text: "owner" });
    const noteId = (note as { id: string }).id;
    assert.equal(selfEvolutionNotes(paths, { ...base, action: "confirm", id: noteId }).status, "confirmed");
    assert.equal(selfEvolutionNotes(paths, { ...base, action: "revoke", id: noteId, reason: "stale" }).status, "revoked");
    const note2 = selfEvolutionNotes(paths, { ...base, action: "create", subject_type: "page", subject_ref: "page:2", text: "owner" });
    assert.equal(selfEvolutionNotes(paths, { ...base, action: "revoke", id: (note2 as { id: string }).id }).status, "revoked");
    assert.equal((selfEvolutionNotes(paths, { ...base, action: "list", subject_type: "page" }).notes as unknown[]).length, 2);

    const handlers = createSelfEvolutionToolHandlers(paths);
    assert.equal(Object.keys(handlers).length, 11);
    assert.equal(typeof handlers.craft_self_evolution_status, "function");
    for (const [name, handler] of Object.entries(handlers)) {
      try {
        handler({
          ...base,
          action: name === "craft_self_evolution_promote_global" ? "unsupported" : "list",
          scenario_key: "branch",
        });
      } catch {

      }
    }
    assert.deepEqual(serializeReceipt({ scope: { visibility: "project", project_ids: ["project:branch"] }, scenario_key: "branch", entries: [] }), {
      scope: { visibility: "project", project_ids: ["project:branch"] }, scenario_key: "branch", entries: [],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
