import assert from "node:assert/strict";
import test from "node:test";
import { fixture, scope, spec } from "./helpers/procedure-invocation-fixture.ts";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { stableDigest } from "../core/digest.ts";
import { ProcedureConfiguration } from "@craft/capability-experience/procedure-configuration";

const signature = { schema: "craft.scenario-signature.v1", scenario_key: "revision-cohort", source: "test" };

function observe(f: Awaited<ReturnType<typeof fixture>>, id: string, outcome: "failed" | "passed", session: string, sourceId: string) {
  const proof = f.service.evidenceRecord({ evidence_id: `proof-${id}`, source_type: "program", confidence: "confirmed", claim: "verified terminal signal" });
  return f.service.workflowEvolutionObserve({ observation_id: id, scenario_key: "revision-cohort", source_kind: "host:codex",
    source_id: sourceId, source_session_id: session, source_digest: `digest-${id}`, outcome, scope,
    scenario_signature: signature, evidence_ids: [proof.id], sanitized: true, content_stored: false }).observation as JsonObject;
}

function configure(f: Awaited<ReturnType<typeof fixture>>) {
  const configuration = new ProcedureConfiguration(f.store);
  return configuration.save({ procedure_id: "revision-base", scope, scenario_id: "revision-cohort", title: "Review", procedure_kind: "workflow", definition: spec() }).procedure as JsonObject;
}

function args(f: Awaited<ReturnType<typeof fixture>>, procedure: JsonObject, failed: JsonObject, recovery: JsonObject, extra: JsonObject = {}): JsonObject {
  const step = (spec().steps as JsonObject[])[0]!;
  return {
    failed_observation_id: String(failed.id), recovery_observation_id: String(recovery.id),
    procedure_id: String(procedure.id), expected_procedure_version: Number(procedure.version),
    base_content_digest: String(procedure.content_digest), scenario_key: "revision-cohort",
    target_ref: { kind: "workflow_step", id: String(step.id), expected_digest: stableDigest(step) },
    revised_text: "Rewrite the review step to check the exact failing assertion.",
    counterfactual_lesson: "The first attempt ignored the failing assertion; inspect it before editing.",
    decision_id: "revision-1", ...extra,
  };
}

test("failure revision pins paired observations without persisting revised prose", async () => {
  const f = await fixture();
  try {
    const procedure = configure(f);
    const failed = observe(f, "obs-failed", "failed", "session-failed", "task-failed");
    const recovery = observe(f, "obs-recovery", "passed", "session-recovery", "task-recovery");
    const input = args(f, procedure, failed, recovery);
    const result = f.service.learningCycleFailureRevision(input);
    assert.equal(result.status, "revision_requested");
    assert.equal(result.host_execution_authority, false);
    const revision = result.revision as JsonObject;
    assert.equal(revision.status, "revision_requested");
    assert.equal(revision.content_stored, false);
    assert.equal(revision.revised_text_digest, stableDigest(String(input.revised_text)));
    assert.equal(revision.counterfactual_lesson_digest, stableDigest(String(input.counterfactual_lesson)));
    assert.equal(f.store.find("workflow_evolution_request", String((revision.request_ref as JsonObject).id)) !== null, true);

    const repeat = f.service.learningCycleFailureRevision(input);
    assert.equal(repeat.idempotent, true);
    assert.equal((repeat.revision as JsonObject).id, revision.id);

    const stored = JSON.stringify(f.store.rawRecords("workflow_evolution_revision"))
      + JSON.stringify(f.store.rawRecords("workflow_evolution_request"));
    assert.equal(stored.includes(String(input.revised_text)), false);
    assert.equal(stored.includes(String(input.counterfactual_lesson)), false);
    assert.equal(stored.includes(String(revision.revised_text_digest)), true);
  } finally { await f.close(); }
});

test("failure revision rejects non-independent or mismatched observations", async () => {
  const f = await fixture();
  try {
    const procedure = configure(f);
    const failed = observe(f, "obs-failed", "failed", "session-failed", "task-failed");
    const sameSession = observe(f, "obs-same-session", "passed", "session-failed", "task-recovery");
    const sameTask = observe(f, "obs-same-task", "passed", "session-recovery", "task-failed");
    const otherOutcome = observe(f, "obs-passed", "passed", "session-other", "task-other");
    assert.throws(() => f.service.learningCycleFailureRevision(args(f, procedure, failed, sameSession, { decision_id: "d1" })), /independent/u);
    assert.throws(() => f.service.learningCycleFailureRevision(args(f, procedure, failed, sameTask, { decision_id: "d2" })), /independent/u);
    assert.throws(() => f.service.learningCycleFailureRevision(args(f, procedure, otherOutcome, observe(f, "obs-failed-2", "failed", "session-f2", "task-f2"), { decision_id: "d3" })), /failed then passed/u);
    assert.throws(() => f.service.learningCycleFailureRevision(args(f, procedure, failed, otherOutcome, { decision_id: "d4", scenario_key: "wrong-cohort" })), /scenario signature/u);
    assert.equal(f.store.count("workflow_evolution_revision"), 0);
  } finally { await f.close(); }
});

test("failure revision refuses unsafe prose and a stale procedure base", async () => {
  const f = await fixture();
  try {
    const procedure = configure(f);
    const failed = observe(f, "obs-failed", "failed", "session-failed", "task-failed");
    const recovery = observe(f, "obs-recovery", "passed", "session-recovery", "task-recovery");
    assert.throws(() => f.service.learningCycleFailureRevision(args(f, procedure, failed, recovery, {
      decision_id: "unsafe", revised_text: "api_key={{SECRET_revision_value}}",
    })), /unsafe/u);
    assert.throws(() => f.service.learningCycleFailureRevision(args(f, procedure, failed, recovery, {
      decision_id: "stale", base_content_digest: `sha256:${"0".repeat(64)}`,
    })), /base digest/u);
    assert.equal(f.store.count("workflow_evolution_revision"), 0);
  } finally { await f.close(); }
});
