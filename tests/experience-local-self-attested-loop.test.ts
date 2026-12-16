import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { projectIdentityFromRoot } from "../core/scope-identity.ts";
import { spec } from "./helpers/procedure-invocation-fixture.ts";
import { runEvaluationOnce } from "../deploy/experience-learning/worker.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-local-procedure-"));
  const project = join(root, "project");
  await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const service = await CraftService.open(store);
  const scopeId = (projectIdentityFromRoot(project).canonical_scope as Record<string, unknown>).id as string;
  service.scopeAliasBind({ scope_kind: "project", scope_id: scopeId, alias_kind: "path", alias: project });
  service.evidenceRecord({ evidence_id: "source", source_type: "program", confidence: "confirmed", claim: "source" });
  service.procedureConfigurationSave({ procedure_id: "p", scope: scopeId, title: "P", scenario_id: "sc",
    procedure_kind: "workflow", definition: spec(), evidence_ids: ["source"] });
  const procedure = store.get("experience_procedure", "p");
  store.save("experience_procedure", "p", { ...procedure, scenario_signature: { project: { id: scopeId }, scenario_key: "sc" } });
  return { root, store, service };
}

async function dispose(f: Awaited<ReturnType<typeof fixture>>) {
  f.store.close();
  await rm(f.root, { recursive: true, force: true });
}

test("local self-attested evaluator runs the full procedure gate chain to current", async () => {
  const previousMode = process.env.CRAFT_LOCAL_SELF_ATTESTED;
  const previousCommand = process.env.CRAFT_LOCAL_EVALUATION_COMMAND;
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  process.env.CRAFT_LOCAL_EVALUATION_COMMAND = JSON.stringify([process.execPath, "-e", "process.exit(0)"]);
  const f = await fixture();
  try {
    let dispatch = f.service.experienceLearningEvaluationDispatch({ procedure_id: "p" }).dispatch as Record<string, unknown>;
    const seen: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      seen.push(String(dispatch.stage));
      const result = f.service.experienceLearningEvaluationRun({ dispatch_id: String(dispatch.id),
        worker_id: "craft-experience-learning-worker", lease_token: "x" }) as Record<string, unknown>;
      assert.equal((result.dispatch as Record<string, unknown>).status, "passed");
      if (result.next_dispatch) dispatch = result.next_dispatch as Record<string, unknown>;
    }
    assert.deepEqual(seen, ["shadow", "held_out", "signoff", "canary"]);
    const procedure = f.service.experienceProcedureGet({ procedure_id: "p" }).procedure as Record<string, unknown>;
    assert.equal(procedure.routeable, true);
    assert.equal(procedure.lifecycle, "routeable");
    assert.deepEqual(procedure.completed_gates, ["shadow", "held_out", "signoff", "canary"]);
  } finally {
    await dispose(f);
    if (previousMode === undefined) delete process.env.CRAFT_LOCAL_SELF_ATTESTED; else process.env.CRAFT_LOCAL_SELF_ATTESTED = previousMode;
    if (previousCommand === undefined) delete process.env.CRAFT_LOCAL_EVALUATION_COMMAND; else process.env.CRAFT_LOCAL_EVALUATION_COMMAND = previousCommand;
  }
});

test("a failing local command stops the chain before current", async () => {
  const previousMode = process.env.CRAFT_LOCAL_SELF_ATTESTED;
  const previousCommand = process.env.CRAFT_LOCAL_EVALUATION_COMMAND;
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  process.env.CRAFT_LOCAL_EVALUATION_COMMAND = JSON.stringify([process.execPath, "-e", "process.exit(1)"]);
  const f = await fixture();
  try {
    const dispatch = f.service.experienceLearningEvaluationDispatch({ procedure_id: "p" }).dispatch as Record<string, unknown>;
    const result = f.service.experienceLearningEvaluationRun({ dispatch_id: String(dispatch.id),
      worker_id: "craft-experience-learning-worker", lease_token: "x" }) as Record<string, unknown>;
    assert.equal((result.dispatch as Record<string, unknown>).status, "failed");
    const procedure = f.service.experienceProcedureGet({ procedure_id: "p" }).procedure as Record<string, unknown>;
    assert.equal(procedure.routeable, false);
  } finally {
    await dispose(f);
    if (previousMode === undefined) delete process.env.CRAFT_LOCAL_SELF_ATTESTED; else process.env.CRAFT_LOCAL_SELF_ATTESTED = previousMode;
    if (previousCommand === undefined) delete process.env.CRAFT_LOCAL_EVALUATION_COMMAND; else process.env.CRAFT_LOCAL_EVALUATION_COMMAND = previousCommand;
  }
});

test("caller-asserted evidence cannot pass a Procedure gate as local self-attestation", async () => {
  const previousMode = process.env.CRAFT_LOCAL_SELF_ATTESTED;
  const previousTrust = process.env.CRAFT_TRUSTED_EVALUATORS;
  const previousCommand = process.env.CRAFT_LOCAL_EVALUATION_COMMAND;
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  process.env.CRAFT_LOCAL_EVALUATION_COMMAND = JSON.stringify([process.execPath, "-e", "process.exit(0)"]);
  delete process.env.CRAFT_TRUSTED_EVALUATORS;
  const f = await fixture();
  try {
    // Complete Shadow through the real evaluator so only the forged Held-out
    // evidence is under test.
    const shadow = f.service.experienceLearningEvaluationDispatch({ procedure_id: "p" }).dispatch as Record<string, unknown>;
    const firstRun = f.service.experienceLearningEvaluationRun({ dispatch_id: String(shadow.id), worker_id: "craft-experience-learning-worker", lease_token: "x" }) as Record<string, unknown>;
    const heldOut = firstRun.next_dispatch as Record<string, unknown>;
    assert.equal(heldOut.stage, "held_out");
    // A caller can create Evidence, and can write any metadata it likes onto
    // it. That must not be accepted as the evaluator's own attestation.
    const forged = f.service.evidenceRecord({ evidence_id: "forged-self-attestation", source_type: "program",
      confidence: "confirmed", claim: "forged", metadata: { attestation_mode: "local_self_attested",
        independent_of_training: false, evaluator_ref: "local:self-attested", status: "passed",
        workflow_run_ids: ["no-such-run"], experience_evaluation_dispatch_id: String(heldOut.id),
        procedure_version: Number(heldOut.procedure_version), definition_digest: String(heldOut.definition_digest) } });
    assert.throws(() => f.service.experienceProcedureGate({ procedure_id: "p", stage: "held_out", passed: true,
      evidence_ids: [forged.id] }), /evaluation_contract_id/u);
  } finally {
    await dispose(f);
    if (previousMode === undefined) delete process.env.CRAFT_LOCAL_SELF_ATTESTED; else process.env.CRAFT_LOCAL_SELF_ATTESTED = previousMode;
    if (previousTrust === undefined) delete process.env.CRAFT_TRUSTED_EVALUATORS; else process.env.CRAFT_TRUSTED_EVALUATORS = previousTrust;
    if (previousCommand === undefined) delete process.env.CRAFT_LOCAL_EVALUATION_COMMAND; else process.env.CRAFT_LOCAL_EVALUATION_COMMAND = previousCommand;
  }
});

test("a configured trusted evaluator registry disables local self-attestation", async () => {
  const previousMode = process.env.CRAFT_LOCAL_SELF_ATTESTED;
  const previousTrust = process.env.CRAFT_TRUSTED_EVALUATORS;
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  process.env.CRAFT_TRUSTED_EVALUATORS = "[]";
  const f = await fixture();
  try {
    const dispatch = f.service.experienceLearningEvaluationDispatch({ procedure_id: "p" }).dispatch as Record<string, unknown>;
    assert.throws(() => f.service.experienceLearningEvaluationRun({ dispatch_id: String(dispatch.id),
      worker_id: "craft-experience-learning-worker", lease_token: "x" }), /candidate steps.*unsupported|awaiting_adapter|trusted/u);
  } finally {
    await dispose(f);
    if (previousMode === undefined) delete process.env.CRAFT_LOCAL_SELF_ATTESTED; else process.env.CRAFT_LOCAL_SELF_ATTESTED = previousMode;
    if (previousTrust === undefined) delete process.env.CRAFT_TRUSTED_EVALUATORS; else process.env.CRAFT_TRUSTED_EVALUATORS = previousTrust;
  }
});

test("the automatic worker drains a local held-out dispatch without an external adapter", async () => {
  const previousMode = process.env.CRAFT_LOCAL_SELF_ATTESTED;
  const previousCommand = process.env.CRAFT_LOCAL_EVALUATION_COMMAND;
  const previousTrusted = process.env.CRAFT_TRUSTED_EVALUATORS;
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  process.env.CRAFT_LOCAL_EVALUATION_COMMAND = JSON.stringify([process.execPath, "-e", "process.exit(0)"]);
  delete process.env.CRAFT_TRUSTED_EVALUATORS;
  const f = await fixture();
  try {
    const service = f.service;
    const dispatch = service.experienceLearningEvaluationDispatch({ procedure_id: "p" }).dispatch as Record<string, unknown>;
    const lease = { worker_id: "craft-experience-learning-worker", lease_token: "x" };
    const first = service.experienceLearningEvaluationRun({ dispatch_id: String(dispatch.id), ...lease }) as Record<string, unknown>;
    const heldOut = first.next_dispatch as Record<string, unknown>;
    assert.equal(heldOut.stage, "held_out");

    // Feed that real held-out dispatch through the automatic worker. It must
    // complete the gate locally rather than returning `awaiting_adapter`.
    const calls: string[] = [];
    const client = { async call(name: string, args: Record<string, unknown> = {}) {
      calls.push(name);
      if (name === "craft_experience_learning_evaluation_dispatch_next") return { status: "idle" };
      if (name === "craft_experience_learning_evaluation_dispatch_list") return { dispatches: [heldOut] };
      if (name === "craft_experience_learning_evaluation_run") {
        return service.experienceLearningEvaluationRun({ dispatch_id: String(args.dispatch_id), ...lease });
      }
      throw new Error(`unexpected tool ${name}`);
    } };
    const result = await runEvaluationOnce(client, process.env);
    // The worker follows next_dispatch, so one held-out dispatch drains the
    // remaining local gates in the same pass.
    assert.equal(result.processed, 3);
    assert.deepEqual((result.outcomes as Record<string, unknown>[]).map(item => item.stage), ["held_out", "signoff", "canary"]);
    assert.ok((result.outcomes as Record<string, unknown>[]).every(item => item.status === "passed"));
    assert.ok(calls.includes("craft_experience_learning_evaluation_run"));
    assert.ok(!calls.includes("craft_evaluation_contract_task_effect_record"));
    const procedure = service.experienceProcedureGet({ procedure_id: "p" }).procedure as Record<string, unknown>;
    assert.equal(procedure.routeable, true, "the automatic worker reaches routeable");
  } finally {
    await dispose(f);
    if (previousMode === undefined) delete process.env.CRAFT_LOCAL_SELF_ATTESTED; else process.env.CRAFT_LOCAL_SELF_ATTESTED = previousMode;
    if (previousCommand === undefined) delete process.env.CRAFT_LOCAL_EVALUATION_COMMAND; else process.env.CRAFT_LOCAL_EVALUATION_COMMAND = previousCommand;
    if (previousTrusted === undefined) delete process.env.CRAFT_TRUSTED_EVALUATORS; else process.env.CRAFT_TRUSTED_EVALUATORS = previousTrusted;
  }
});
