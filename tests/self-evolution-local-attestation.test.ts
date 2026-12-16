import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { extractDurableStatements } from "../core/domains/durable-statements.ts";
import { promoteVerifiedTurnToProjectCurrent } from "../core/interfaces/codex-hook-bridge.ts";
import { selfEvolutionLookup, selfEvolutionPromoteProject, selfEvolutionRecord, selfEvolutionUse } from "../core/self-evolution/tools.ts";

const binding = `${"a".repeat(32)}.${"b".repeat(32)}`;

function weakVerdict(record: { id: string; content_digest: string; version: number }, overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "local:self-attested",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    attestation_mode: "local_self_attested",
    independent: false,
    verified: true,
    report_passed: true,
    evidence_ref: "local:test-command",
    evidence_digest: `sha256:${"a".repeat(64)}`,
    evaluated_at: "2026-01-01T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
    ...overrides,
  };
}

test("local self-attested verdict promotes a candidate and the asset is recalled by lookup/use", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-local-attestation-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  try {
    const recorded = selfEvolutionRecord(paths, { ...base, asset_kind: "procedure", scenario_key: "general", content_digest: `sha256:${"b".repeat(64)}`,
      source_refs: [{ kind: "task_trace", session_id: "source-session", task_id: "source-task" }] }) as { record: { id: string; content_digest: string; version: number } };
    const verdict = weakVerdict(recorded.record);
    const promoted = selfEvolutionPromoteProject(paths, { ...base, candidate_id: recorded.record.id, verdict }) as {
      status: string; validation: { allowed: boolean; reasons: string[] }; record: { history: Array<{ evaluation_context?: Record<string, unknown> }> };
    };
    assert.equal(promoted.status, "project_current");
    assert.deepEqual(promoted.validation.reasons, []);
    const evaluation = [...promoted.record.history].reverse().find(item => item.evaluation_context)?.evaluation_context;
    assert.equal(evaluation?.attestation_mode, "local_self_attested");
    assert.equal(evaluation?.independent, false);

    const lookup = selfEvolutionLookup(paths, { ...base, scenario_key: "general" }) as { entries: Array<{ id: string; status: string }> };
    assert.equal(lookup.entries[0]?.id, recorded.record.id);
    assert.equal(lookup.entries[0]?.status, "project_current");

    const used = selfEvolutionUse(paths, { ...base, action: "record", record_id: recorded.record.id,
      receipt_id: "receipt-1", session_id: "use-session", task_id: "use-task", stage: "opened", outcome: "unknown" }) as { record_id: string };
    assert.equal(used.record_id, recorded.record.id);
    selfEvolutionUse(paths, { ...base, action: "record", record_id: recorded.record.id,
      receipt_id: "receipt-1", session_id: "use-session", task_id: "use-task", stage: "applied", outcome: "unknown" });
    selfEvolutionUse(paths, { ...base, action: "record", record_id: recorded.record.id,
      receipt_id: "receipt-1", session_id: "use-session", task_id: "use-task", stage: "outcome", outcome: "pass" });
    const confirmed = selfEvolutionUse(paths, { ...base, action: "query", record_id: recorded.record.id }) as { confirmed: boolean };
    assert.equal(confirmed.confirmed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("durable statement extraction drops overlong facts before governance", () => {
  assert.equal(extractDurableStatements("本项目约定是使用 pnpm").length, 1);
  assert.deepEqual(extractDurableStatements(`本项目约定是${"a".repeat(300)}`), []);
});

test("verified turn helper records and promotes the same turn exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-hook-attestation-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  try {
    const input = { scopeId: "project:alpha", projectRoot: project, sessionId: "source-session", taskId: "source-task",
      turnId: "turn-1", scenarioKey: "general", observationId: "observation-1", verificationRef: `sha256:${"d".repeat(64)}`,
      statement: "Verified workflow: run the test command" };
    const first = promoteVerifiedTurnToProjectCurrent(paths, input) as { status: string; candidate_id: string; attestation_mode: string; independent: boolean };
    assert.equal(first.status, "project_current");
    assert.equal(first.attestation_mode, "local_self_attested");
    assert.equal(first.independent, false);
    const again = promoteVerifiedTurnToProjectCurrent(paths, input) as { status: string; candidate_id: string; idempotent?: boolean };
    assert.equal(again.candidate_id, first.candidate_id);
    assert.equal(again.status, "project_current");
    assert.equal(again.idempotent, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local self-attested verdict rejects unsupported mode, spoofed independence and signatures", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-attestation-negative-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  try {
    const recorded = selfEvolutionRecord(paths, { ...base, asset_kind: "procedure", scenario_key: "general", content_digest: `sha256:${"e".repeat(64)}`,
      source_refs: [{ kind: "task_trace", session_id: "source-session", task_id: "source-task" }] }) as { record: { id: string; content_digest: string; version: number } };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ attestation_mode: "signed" }, /attestation_mode is unsupported/u],
      [{ independent: true }, /independent=false/u],
      // Omitting attestation_mode must not turn an unsigned claim into an
      // independent verdict: independence needs a signed verifier identity.
      [{ attestation_mode: undefined, independent: true }, /signed verifier identity/u],
      [{ verifier: "external:local" }, /requires the craft-eval verifier label/u],
      [{ verifier_signature: "fixture", verifier_key_id: "local" }, /must not carry a signature/u],
    ];
    for (const [overrides, expected] of cases) {
      const promoted = selfEvolutionPromoteProject(paths, { ...base, candidate_id: recorded.record.id,
        verdict: weakVerdict(recorded.record, overrides) }) as { status: string; validation: { allowed: boolean; reasons: string[] } };
      assert.equal(promoted.status, "diagnostic");
      assert.equal(promoted.validation.allowed, false);
      assert(promoted.validation.reasons.some(reason => expected.test(reason)), JSON.stringify(promoted.validation.reasons));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("strict promotion rejects a local self-attested verdict", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-strict-attestation-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: binding, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  try {
    const recorded = selfEvolutionRecord(paths, { ...base, asset_kind: "procedure", scenario_key: "general", content_digest: `sha256:${"c".repeat(64)}`,
      source_refs: [{ kind: "task_trace", session_id: "source-session", task_id: "source-task" }] }) as { record: { id: string; content_digest: string; version: number } };
    const verdict = weakVerdict(recorded.record);
    const promoted = selfEvolutionPromoteProject(paths, { ...base, candidate_id: recorded.record.id, verdict,
      trusted_verifiers: ["craft-eval"] }) as { status: string; validation: { allowed: boolean } };
    assert.equal(promoted.status, "diagnostic");
    assert.equal(promoted.validation.allowed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
