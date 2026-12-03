import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  selfEvolutionFeedback,
  selfEvolutionLegacyAccumulate,
  selfEvolutionLegacyFeedback,
  selfEvolutionLegacyPromote,
  selfEvolutionLegacySearch,
  selfEvolutionLookup,
  selfEvolutionLookupForContext,
  selfEvolutionNotes,
  selfEvolutionPromoteProject,
  selfEvolutionRecord,
  selfEvolutionScenario,
  selfEvolutionWorldModel,
} from "../core/self-evolution/tools.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";

test("tool facade connects TaskTrace, scenario, world model, promotion and notes", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-self-evolution-tools-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: `${"a".repeat(32)}.${"b".repeat(32)}`, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  try {
    assert.throws(() => selfEvolutionLookup(paths, { ...base, project_binding: "" }), /project_binding/u);
    assert.throws(() => selfEvolutionLookup(paths, { ...base, project_binding: undefined, scope: { id: "project:alpha" } }), /project_binding/u);
    assert.equal((selfEvolutionLookup(paths, { ...base, project_binding: undefined, evolution_binding_verified: true, scenario_key: "general" }) as { entries: unknown[] }).entries.length, 0);
    assert.deepEqual((selfEvolutionLookupForContext(paths, { project_root: project, scope: base.scope, scenario_key: "general" }) as unknown as { entries?: unknown[] }).entries, []);
    const scenario = selfEvolutionScenario(paths, {
      ...base,
      action: "register",
      key: "product.web.acceptance",
      domain_hint: "experience",
      selectors: { asset_kind: ["acceptance"], ui_action: ["click"] },
      applies_when: "页面操作有独立页面断言",
      excludes: "只读描述",
      reuse_form: "procedure",
      verification: "external",
    });
    assert.equal((scenario as { key?: string }).key, "product.web.acceptance");
    selfEvolutionScenario(paths, { ...base, action: "activate", key: "product.web.acceptance" });

    const record = selfEvolutionRecord(paths, {
      ...base,
      task_trace: {
        goal: "验收订单页",
        source_kind: "tool_trace",
        steps: [{ kind: "ui_action", name: "click", outcome: "passed" }],
        artifacts: [{ kind: "dom", ref: "dom:order", digest: "sha256:dom" }],
        verifier: { kind: "page_assertion", outcome: "passed", evidence_ref: "assert:order" },
        user_corrections: [],
        approvals: [],
        scope: { visibility: "project", project_ids: ["project:alpha"] },
        session_id: "session-a",
        task_id: "task-a",
      },
    }) as { record: { id: string; content_digest: string; version: number; asset_kind: string; scenario_key: string }; scenario_key: string };
    assert.equal(record.record.asset_kind, "acceptance");
    assert.equal(record.scenario_key, "product.web.acceptance");

    const verdict = {
      schema_version: "craft.self-evolution.verdict.v1",
      candidate_id: record.record.id,
      candidate_digest: record.record.content_digest,
      candidate_version: record.record.version,
      contract_id: "contract:web",
      contract_version: "craft.self-evolution.contract.v1",
      verifier: "external:test",
      verified: true,
      report_passed: true,
      evidence_ref: "report:1",
      evidence_digest: "sha256:" + "a".repeat(64),
      evaluated_at: "2026-01-01T00:00:00.000Z",
      evaluator_session_id: "evaluator-session",
      evaluator_task_id: "evaluator-task",
      source_session_id: "source-session",
      source_task_id: "source-task",
      held_out: false,
      scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
      gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
    };
    const promoted = selfEvolutionPromoteProject(paths, { ...base, candidate_id: record.record.id, verdict }) as { status: string };
    assert.equal(promoted.status, "project_current");

    const lookup = selfEvolutionLookup(paths, { ...base, scenario_key: "product.web.acceptance" }) as {
      entries: Array<{ id: string; status: string; scope?: unknown }>;
    };
    assert.equal(lookup.entries[0]?.id, record.record.id);
    assert.equal(lookup.entries[0]?.status, "project_current");

    const feedback = selfEvolutionFeedback(paths, {
      ...base,
      candidate_id: record.record.id,
      status: "confirmed",
      receipt_id: "receipt:1",
      session_id: "session-b",
      task_id: "task-b",
      turn_id: "turn-b",
      evidence_ref: "evidence:b",
    }) as { status: string };
    assert.equal(feedback.status, "project_current");

    const note = selfEvolutionNotes(paths, {
      ...base,
      action: "create",
      subject_type: "page",
      subject_ref: "page:orders",
      text: "订单审批列表；tenant=acme",
    }) as { subject_type: string; status: string };
    assert.equal(note.subject_type, "page");
    assert.equal(note.status, "observed");

    const entity = selfEvolutionWorldModel(paths, {
      ...base,
      action: "register",
      kind: "system",
      name: "订单系统",
      identity: { key: "orders" },
    }) as { id: string; kind: string };
    assert.equal(entity.kind, "system");
    const resolved = selfEvolutionWorldModel(paths, { ...base, action: "resolve", query: "订单系统" }) as { id: string };
    assert.equal(resolved.id, entity.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy tool aliases require binding and use the canonical governed store", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-self-evolution-legacy-tools-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: `${"c".repeat(32)}.${"d".repeat(32)}`, project_root: project, scope: { kind: "project", id: "project:legacy" } };
  try {
    assert.throws(() => selfEvolutionLegacyAccumulate(paths, { ...base, project_binding: "", statement: "legacy" }), /project_binding/u);
    assert.throws(() => selfEvolutionLegacyAccumulate(paths, { ...base, statement: "" }), /statement/u);

    const candidate = selfEvolutionLegacyAccumulate(paths, {
      ...base,
      statement: "legacy runbook",
      domain: "experience",
      scenario_key: "legacy.runbook",
    }) as { id: string; status: string; asset_kind: string; content_digest: string; version: number };
    assert.equal(candidate.status, "candidate");
    assert.equal(candidate.asset_kind, "procedure");
    assert.equal("statement_digest" in candidate, false);

    const explicitKind = selfEvolutionLegacyAccumulate(paths, {
      ...base,
      statement: "legacy fact",
      asset_kind: "fact",
      scenario_key: "legacy.fact",
    }) as { scenario_key: string };
    assert.equal(explicitKind.scenario_key, "legacy.fact");
    const defaultScenario = selfEvolutionLegacyAccumulate(paths, {
      ...base,
      statement: "legacy default",
    }) as { scenario_key: string };
    assert.equal(defaultScenario.scenario_key, "general");

    const verdict = {
      schema_version: "craft.self-evolution.verdict.v1",
      candidate_id: candidate.id,
      candidate_digest: candidate.content_digest,
      candidate_version: candidate.version,
      contract_id: "contract:legacy",
      contract_version: "craft.self-evolution.contract.v1",
      verifier: "craft-eval",
      verified: true,
      report_passed: true,
      evidence_ref: "report:legacy",
      evidence_digest: `sha256:${"e".repeat(64)}`,
      evaluated_at: "2026-11-29T00:00:00.000Z",
      evaluator_session_id: "legacy-evaluator-session",
      evaluator_task_id: "legacy-evaluator-task",
      source_session_id: "legacy-source-session",
      source_task_id: "legacy-source-task",
      held_out: false,
      scope_envelope: { visibility: "project", project_ids: ["project:legacy"] },
      gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
    };
    const promoted = selfEvolutionLegacyPromote(paths, { ...base, id: candidate.id, verdict }) as { status: string };
    assert.equal(promoted.status, "project_current");

    const local = selfEvolutionLegacySearch(paths, { ...base, scenario_key: "legacy.runbook" }) as {
      entries: Array<{ id: string; status: string }>;
      receipt: { scope: { project_ids?: string[] } };
    };
    assert.equal(local.entries[0]?.id, candidate.id);
    assert.equal(local.entries[0]?.status, "project_current");
    assert.deepEqual(local.receipt.scope.project_ids, ["project:legacy"]);
    const withGlobal = selfEvolutionLegacySearch(paths, { ...base, scenario_key: "legacy.runbook", include_global: true }) as {
      entries: Array<{ id: string }>;
    };
    assert.equal(withGlobal.entries[0]?.id, candidate.id);

    const feedback = selfEvolutionLegacyFeedback(paths, {
      ...base,
      id: candidate.id,
      status: "confirmed",
      receipt_id: "receipt:legacy",
      session_id: "legacy-feedback-session",
      task_id: "legacy-feedback-task",
      turn_id: "legacy-feedback-turn",
      evidence_ref: "evidence:legacy",
    }) as { status: string };
    assert.equal(feedback.status, "project_current");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
