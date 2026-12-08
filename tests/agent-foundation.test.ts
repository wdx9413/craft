import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftService } from "../core/service.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-agent-foundation-"));
  const projectRoot = join(root, "project"); await mkdir(projectRoot);
  const store = await new CraftStore(craftPaths(root)).open();
  const service = new CraftService(store);
  // Bind through the public path so the alias carries its digest; a raw
  // store.create without one is rejected by the content resolvers.
  service.scopeAliasBind({ scope_kind: "project", scope_id: "p", alias_kind: "path", alias: projectRoot });
  return { root, store, service };
}

test("memory governance is candidate-first, conflict-aware and expiring", async () => {
  const { root, store, service } = await fixture();
  try {
    service.knowledgeMemoryInstallBuiltins();
    service.memoryPolicySave({ mode: "propose" });
    const source = service.knowledgeSourceRegister({ source_id: "src", kind: "custom", label: "test", scope_kind: "project", scope_id: "p", locator: "local", content_digest: "sha256:test", trust: "bounded", access: "proposal_only" }).source as JsonObject;
    const evidence = service.evidenceRecord({ evidence_id: "ev", source_type: "test", claim: "verified", confidence: "confirmed" });
    const first = service.memoryCandidatePropose({ candidate_id: "c1", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "editor", content: "use markdown", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.equal(first.status, "candidate");
    // No proposer means an agent wrote it, and the record says so out loud.
    assert.equal(first.proposed_by, "agent");
    const humanWritten = service.memoryCandidatePropose({ candidate_id: "c1-signed", source_id: source.id, kind: "preference",
      scope_kind: "project", scope_id: "p", topic: "shell", content: "use fish", evidence_ids: [evidence.id], proposed_by: " user:alex " }).candidate as JsonObject;
    assert.equal(humanWritten.proposed_by, "user:alex", "the proposer is trimmed, not stored with padding");
    for (const bad of ["   ", "a\nb", 42, "x".repeat(121)]) {
      assert.throws(() => service.memoryCandidatePropose({ candidate_id: "c1-bad", source_id: source.id, kind: "preference",
        scope_kind: "project", scope_id: "p", topic: "bad", content: "bad", evidence_ids: [evidence.id], proposed_by: bad }), /proposed_by/u);
    }
    assert.equal(service.memoryCandidatePropose({ candidate_id: "c1", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "editor", content: "use markdown", evidence_ids: [evidence.id] }).idempotent, true);
    const dated = service.memoryCandidatePropose({ candidate_id: "dated", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "dated", content: "dated", evidence_ids: [evidence.id], observed_at: "2026-01-01T00:00:00.000Z", effective_from: "2026-01-02T00:00:00.000Z" }).candidate as JsonObject;
    assert.equal(dated.observed_at, "2026-01-01T00:00:00.000Z");
    assert.throws(() => service.memoryCandidatePropose({ candidate_id: "bad-date", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "bad-date", content: "bad", observed_at: "never" }), /Invalid time value|ISO/u);
    const conflict = service.memoryCandidatePropose({ candidate_id: "c2", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "editor", content: "use json", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.equal(conflict.status, "conflict_pending");
    assert.throws(() => service.memoryCandidateReview({ candidate_id: "c2", decision: "approve", reviewer: "human", reason: "ok" }), /conflict/);
    service.memoryConflictResolve({ candidate_id: "c2", resolution: "keep", actor: "human", reason: "newer preference" });
    const approved = service.memoryCandidateReview({ candidate_id: "c2", decision: "approve", reviewer: "human", reason: "checked" }).candidate as JsonObject;
    // The workbench projection must carry the review record; otherwise the page
    // can never say who accepted this memory.
    const catalog = service.workbenchResourceCatalogView({ kind: "memory", limit: 50 }) as JsonObject;
    const projected = (catalog.items as JsonObject[]).find((item) => item.id === "c2")!;
    assert.equal((projected.review as JsonObject).reviewer, "human");
    assert.equal(typeof (projected.review as JsonObject).reason_digest, "string");
    const memory = service.memoryLedgerRememberApproved({ candidate_id: approved.id }).memory as JsonObject;
    assert.equal(memory.status, "active");
    const studioCandidate = service.workbenchMemorySave({ candidate_id: "studio-c", source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "temporary context", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.equal(studioCandidate.status, "candidate");
    assert.equal(store.find("memory_item", "studio-c"), null);
    const expired = service.memoryExpirySweep({ now: "2035-01-01T00:00:00.000Z" });
    assert.equal(Number(expired.count) >= 0, true);
    const claimEvidence = service.evidenceRecord({ evidence_id: "claim-expiry-evidence", source_type: "test", claim: "claim", confidence: "bounded" });
  const expiringClaim = service.knowledgeClaimSave({ claim_id: "expiring-claim", kind: "fact", content: "temporary claim", scope: "global", evidence_ids: [claimEvidence.id], valid_until: "2020-01-01T00:00:00.000Z" }).claim as JsonObject;
    assert.throws(() => service.knowledgeClaimReview({ claim_id: expiringClaim.id, status: "reviewed", reviewer: "human", reason: "checked" }),
      /managed Host review and independent effectiveness evaluation/u);
    assert.equal((service.knowledgeExpirySweep({ now: "2035-01-01T00:00:00.000Z" }).expired as JsonObject[]).some((item) => item.id === expiringClaim.id), false,
      "an unreviewed candidate is not a formal Knowledge asset subject to automatic expiry");
    assert.throws(() => service.knowledgeConflictResolve({ claim_id: expiringClaim.id, decision: "reviewed", reviewer: "human", reason: "rechecked" }),
      /managed Host review and independent effectiveness evaluation/u);
    assert.throws(() => service.knowledgeConflictResolve({ claim_id: expiringClaim.id, decision: "bad", reviewer: "human", reason: "x" }), /unsupported/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "token=secret-value" }), /credentials/);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("workflow DAG validates, checkpoints and detects drift", async () => {
  const { root, store, service } = await fixture();
  try {
    const workflow = service.workflowDagSave({ workflow_id: "wf", name: "DAG", nodes: [{ id: "a", type: "action" }, { id: "b", type: "human_gate", depends_on: ["a"], side_effect: "local_write" }] }).workflow as JsonObject;
    assert.equal((service.workflowDagGet({ workflow_id: workflow.id, version: workflow.version }).workflow as JsonObject).id, workflow.id);
    assert.equal(workflow.lifecycle, "draft");
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "action", depends_on: ["b"] }, { id: "b", type: "action", depends_on: ["a"] }] }), /cycle/);
    const checkpoint = service.workflowDagCheckpoint({ checkpoint_id: "cp", run_id: "run", workflow_id: "wf", completed: ["a"], pending: ["b"], state_digest: "sha256:state" }).checkpoint as JsonObject;
    assert.equal(service.workflowDagResume({ checkpoint_id: checkpoint.id, graph_digest: workflow.graph_digest, state_digest: "sha256:state" }).status, "ready");
    assert.equal(service.workflowDagResume({ checkpoint_id: checkpoint.id, graph_digest: "sha256:drift" }).status, "needs_replan");
    assert.equal((service.workflowDagExport({ workflow_id: "wf" }).document as JsonObject).nodes instanceof Array, true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("task state is append-only and optimistic-concurrency protected", async () => {
  const { root, store, service } = await fixture();
  try {
    const first = service.taskStateTransition({ task_id: "task", state: "running", actor: "agent", reason: "start" });
    assert.equal((first.projection as JsonObject).state_revision, 1);
    assert.throws(() => service.taskStateTransition({ task_id: "task", state: "completed", actor: "agent", expected_revision: 0 }), /Concurrent/);
    service.taskStateTransition({ task_id: "task", state: "completed", actor: "human", expected_revision: 1, reason: "verified" });
    const replay = service.taskStateReplay({ task_id: "task" });
    assert.deepEqual({ state: replay.state, state_revision: replay.state_revision }, { state: "completed", state_revision: 2 });
    assert.equal((service.taskStateGet({ task_id: "task" }).events as unknown[]).length, 2);
    assert.equal((service.taskStateTransition({ task_id: "defaults", state: "prepared" }).projection as JsonObject).actor, "system");
    assert.throws(() => service.taskStateTransition({ task_id: "bad", state: "unknown" }), /unsupported/);
    assert.throws(() => service.taskStateTransition({ task_id: "bad", state: "running", expected_revision: -1 }), /non-negative/);
    assert.throws(() => service.taskStateTransition({ task_id: "bad", state: "running", expected_revision: 1.5 }), /non-negative/);
    assert.throws(() => service.taskStateTransition({ task_id: "bad", state: "running", actor: " " }), /actor must not be empty/u);
    assert.throws(() => service.taskStateTransition({ task_id: "bad", state: "running", evidence_ids: ["missing"] }), /Unknown evidence/);
    store.create("task_state_projection", "implicit", { task_id: "implicit" });
    assert.equal((service.taskStateTransition({ task_id: "implicit", state: "running" }).projection as JsonObject).state_revision, 1);
    assert.equal((service.taskStateGet({ task_id: "missing" }).projection), null);
    assert.deepEqual(service.taskStateReplay({ task_id: "missing" }), { task_id: "missing", state: "prepared", state_revision: 0, event_count: 0 });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("governance kernels fail closed on invalid, drifted and idempotent inputs", async () => {
  const { root, store, service } = await fixture();
  try {
    service.memoryPolicySave({ mode: "propose" });
    const source = service.knowledgeSourceRegister({ source_id: "edge-source", kind: "custom", label: "edge", scope_kind: "project", scope_id: "p", locator: "offline://edge", content_digest: "sha256:edge", trust: "bounded", access: "proposal_only" }).source as JsonObject;
    const evidence = service.evidenceRecord({ evidence_id: "edge-evidence", source_type: "test", claim: "bounded", confidence: "bounded" });
    const generated = service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "temporary", topic: "edge", valid_until: "2999-01-01T00:00:00.000Z" }).candidate as JsonObject;
    assert.match(String(generated.id), /^memory_candidate_/);
    const episodic = service.memoryCandidatePropose({ candidate_id: "episodic", source_id: source.id, kind: "episodic", scope_kind: "project", scope_id: "p", content: "episode", topic: "episode", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.ok(episodic.valid_until);
    const explicitNull = service.memoryCandidatePropose({ candidate_id: "null-validity", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", content: "stable", topic: "stable", valid_until: null }).candidate as JsonObject;
    assert.equal(explicitNull.valid_until, null);
    store.create("memory_candidate", "expired-seed", { scope: { kind: "project", id: "p" }, topic: "edge", content_digest: "other", status: "expired" });
    store.create("memory_candidate", "rejected-seed", { scope: { kind: "project", id: "p" }, topic: "edge", content_digest: "other", status: "rejected" });
    store.create("memory_candidate", "scope-less-seed", { scope: null, topic: "edge", content_digest: "other", status: "candidate" });
    assert.deepEqual((service.memoryCandidatePropose({ candidate_id: String(generated.id), source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "temporary", topic: "edge", valid_until: "2999-01-01T00:00:00.000Z" }).candidate as JsonObject).id, generated.id);
    assert.throws(() => service.memoryCandidatePropose({ candidate_id: String(generated.id), source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "changed", topic: "edge" }), /idempotency/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "bad", scope_kind: "project", scope_id: "p", content: "x" }), /unsupported/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "bad", scope_id: "p", content: "x" }), /unsupported/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "x", valid_until: "bad" }), /ISO/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "x", evidence_ids: ["e", "e"] }), /unique/);
    assert.throws(() => service.memoryCandidateReview({ candidate_id: String(generated.id), decision: "approve", reviewer: "r", reason: "ok" }), /bounded/);
    const rejected = service.memoryCandidateReview({ candidate_id: String(generated.id), decision: "reject", reviewer: "r", reason: "no" }).candidate as JsonObject;
    assert.equal(rejected.status, "rejected");
    assert.throws(() => service.memoryLedgerRememberApproved({ candidate_id: String(rejected.id) }), /approved/);
    const approved = service.memoryCandidateReview({ candidate_id: String(episodic.id), decision: "approve", reviewer: "r", reason: "ok" }).candidate as JsonObject;
    const ledger = service.memoryLedgerRememberApproved({ candidate_id: approved.id, memory_id: "edge-memory" }).memory as JsonObject;
    assert.equal(ledger.id, "edge-memory");
    assert.throws(() => service.memoryConflictResolve({ candidate_id: String(approved.id), resolution: "bad", actor: "r", reason: "x" }), /unsupported/);
    const noConflict = service.memoryConflictResolve({ candidate_id: String(approved.id), resolution: "dismiss", actor: "r", reason: "x" }).candidate as JsonObject;
    assert.equal(noConflict.status, "rejected");
    assert.throws(() => service.memoryExpirySweep({ now: "bad" }), /ISO/);
    const expired = service.memoryExpirySweep({ now: "2999-01-01T00:00:00.000Z" });
    assert.ok(Number(expired.count) >= 1);
    assert.throws(() => service.memorySessionFinalize({ session_id: "s", summary: "token=secret-value" }), /credentials/);
    const finalized = service.memorySessionFinalize({ session_id: "s", summary: "redacted", candidate_ids: [String(noConflict.id)] });
    assert.equal(finalized.content_free, true);
    assert.deepEqual(service.memorySessionFinalize({ session_id: "empty-session", summary: "redacted" }).candidates, []);
    assert.throws(() => service.memoryConsolidateGoverned({ candidate_ids: [String(noConflict.id)], summary: "x" }), /at least two/);
    assert.throws(() => service.memoryConsolidateGoverned({ candidate_ids: [String(approved.id), String(rejected.id)], summary: "x" }), /approved/);
    const c1 = service.memoryCandidatePropose({ candidate_id: "c1-edge", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "theme", content: "dark", evidence_ids: [evidence.id] }).candidate as JsonObject;
    const c2 = service.memoryCandidatePropose({ candidate_id: "c2-edge", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "theme", content: "light", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.equal(c2.status, "conflict_pending");
    assert.throws(() => service.memoryCandidateReview({ candidate_id: c2.id, decision: "approve", reviewer: "r", reason: "x" }), /conflict/);
    service.memoryConflictResolve({ candidate_id: c2.id, resolution: "supersede", actor: "r", reason: "new" });
    service.memoryCandidateReview({ candidate_id: c1.id, decision: "approve", reviewer: "r", reason: "checked" });
    service.memoryCandidateReview({ candidate_id: c2.id, decision: "approve", reviewer: "r", reason: "checked" });
    assert.equal((service.memoryConflictList({ limit: 10 }).conflicts as JsonObject[]).length, 0);
    const consolidation = service.memoryConsolidateGoverned({ candidate_ids: [c1.id, c2.id], consolidation_id: "consolidation", summary: "summary" });
    assert.equal((consolidation.consolidation as JsonObject).status, "candidate");
    assert.equal((service.memoryConsolidateGoverned({ candidate_ids: [c1.id, c2.id], consolidation_id: "consolidation", summary: "summary" }) as JsonObject).idempotent, true);
    assert.throws(() => service.memoryConsolidateGoverned({ candidate_ids: [c1.id, c2.id], consolidation_id: "consolidation", summary: "changed" }), /idempotency/);
    const kept = service.memoryCandidatePropose({ candidate_id: "keep-edge", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "keep", content: "one", evidence_ids: [evidence.id] }).candidate as JsonObject;
    store.save("memory_candidate", String(kept.id), { ...store.get("memory_candidate", String(kept.id)), conflict_ids: ["missing-conflict"] });
    assert.equal((service.memoryConflictResolve({ candidate_id: kept.id, resolution: "keep", actor: "r", reason: "keep" }).candidate as JsonObject).status, "candidate");
    await writeFile(join(root, "workflows", "noop"), "", { flag: "w" }).catch(() => undefined);
    assert.ok(store.find("memory_ledger", "edge-memory"));
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "procedural", scope_kind: "project", scope_id: "p", content: "procedure", topic: "proc" }), /requires Evidence/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "x", evidence_ids: "bad" as never }), /array/);
    assert.throws(() => service.memoryCandidatePropose({ source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "x", confidence: "bad" }), /unsupported/);
    assert.throws(() => service.memoryCandidateReview({ candidate_id: String(noConflict.id), decision: "bad", reviewer: "r", reason: "x" }), /decision/);
    assert.equal((service.memoryConflictList({}).conflicts as JsonObject[]).length, 0);
    store.save("memory_candidate", String(noConflict.id), { ...store.get("memory_candidate", String(noConflict.id)), conflict_ids: "bad" });
    assert.equal((service.memoryConflictResolve({ candidate_id: noConflict.id, resolution: "dismiss", actor: "r", reason: "x" }).candidate as JsonObject).status, "rejected");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("workflow DAG lifecycle and import/export error paths", async () => {
  const { root, store, service } = await fixture();
  try {
    assert.throws(() => service.workflowDagValidate({}), /at least one/);
    assert.throws(() => service.workflowDagValidate({ nodes: [null] }), /object/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "bad" }] }), /unsupported node/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "action" }, { id: "a", type: "action" }] }), /duplicate/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "action", depends_on: "x" }] }), /depends_on/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "action", depends_on: ["a"] }] }), /itself/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "retry" }] }), /max_attempts/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "subworkflow" }] }), /workflow_id/);
    assert.throws(() => service.workflowDagValidate({ nodes: [{ id: "a", type: "action", depends_on: ["missing"] }] }), /unknown/);
    const shared = service.workflowDagValidate({ inputs: { x: "string" }, outputs: { y: "string" }, checkpoint_policy: { mode: "manual" }, nodes: [{ id: "a", type: "action" }, { id: "b", type: "action", depends_on: ["a"] }, { id: "c", type: "condition", depends_on: ["a"] }] });
    assert.equal((shared.nodes as JsonObject[]).length, 3);
    const workflow = service.workflowDagSave({ name: "Edge", nodes: [{ id: "a", type: "action", side_effect: "read_only" }, { id: "b", type: "retry", depends_on: ["a", "a"], max_attempts: 2 }, { id: "c", type: "subworkflow", depends_on: ["b"], workflow_id: "child" }] }).workflow as JsonObject;
    assert.match(String(workflow.id), /^workflow_dag_/);
    assert.equal((service.workflowDagSave({ workflow_id: workflow.id, name: "Edge", nodes: (workflow.graph as JsonObject).nodes as JsonObject[] }) as JsonObject).idempotent, true);
    assert.throws(() => service.workflowDagSave({ workflow_id: workflow.id, name: "Changed", nodes: [{ id: "a", type: "action" }] }), /idempotency/);
    assert.throws(() => service.workflowDagSave({ name: "secret=abcdefghi", nodes: [{ id: "a", type: "action" }] }), /credentials/);
    assert.throws(() => service.workflowDagTransition({ workflow_id: workflow.id, target: "routable", reason: "x" }), /Invalid/);
    service.workflowDagTransition({ workflow_id: workflow.id, target: "candidate", reason: "review" });
    assert.throws(() => service.workflowDagTransition({ workflow_id: workflow.id, target: "verified", reason: "x", evaluation_run_id: "missing" }), /Unknown/);
    const candidate = store.get("workflow_dag", String(workflow.id));
    store.create("evaluation_run", "eval-edge", { verdict: "failed", split: "held_out", subject_type: "workflow_dag",
      subject_id: workflow.id, subject_version: candidate.version });
    assert.throws(() => service.workflowDagTransition({ workflow_id: workflow.id, target: "verified", reason: "x", evaluation_run_id: "eval-edge" }), /passed/);
    store.save("evaluation_run", "eval-edge", { verdict: "passed", split: "held_out", subject_type: "workflow_dag",
      subject_id: workflow.id, subject_version: candidate.version });
    service.workflowDagTransition({ workflow_id: workflow.id, target: "verified", reason: "verified", evaluation_run_id: "eval-edge" });
    service.workflowDagTransition({ workflow_id: workflow.id, target: "canary", reason: "canary" });
    assert.throws(() => service.workflowDagTransition({ workflow_id: workflow.id, target: "routable", reason: "route", evaluation_run_id: "eval-edge" }), /canary_receipt/);
    service.workflowDagTransition({ workflow_id: workflow.id, target: "routable", reason: "route", evaluation_run_id: "eval-edge", canary_receipt: "receipt" });
    assert.throws(() => service.workflowDagTransition({ workflow_id: workflow.id, target: "draft", reason: "bad" }), /Invalid/);
    const checkpoint = service.workflowDagCheckpoint({ run_id: "run-edge", workflow_id: workflow.id, completed: ["a"], pending: ["b"], active: ["c"] }).checkpoint as JsonObject;
    assert.equal(service.workflowDagResume({ checkpoint_id: checkpoint.id }).status, "ready");
    assert.equal(service.workflowDagResume({ checkpoint_id: checkpoint.id, state_digest: "drift" }).status, "needs_replan");
    assert.equal((service.workflowDagCancel({ run_id: "run-edge", reason: "stop" }).run as JsonObject).status, "cancelled");
    assert.equal(service.workflowDagReplan({ checkpoint_id: checkpoint.id, reason: "drift" }).replan_required, true);
    assert.throws(() => service.workflowDagImport({ document: [] }), /object/);
    const exported = service.workflowDagExport({ workflow_id: workflow.id });
    assert.equal((exported.document as JsonObject).graph_digest, workflow.graph_digest);
    await writeFile(String(workflow.file_path), "{}\n");
    assert.equal((service.workflowDagExport({ workflow_id: workflow.id, version: workflow.version }) as JsonObject).file_drift, true);
    store.create("workflow_dag", "no-file", { name: "No file", description: "", graph: { nodes: [{ id: "a", type: "action", depends_on: [], side_effect: "read_only" }], inputs: {}, outputs: {}, checkpoint_policy: { mode: "step" } }, graph_digest: "sha256:none", identity_digest: "sha256:none", lifecycle: "draft", automation_authority: false });
    assert.equal((service.workflowDagExport({ workflow_id: "no-file" }) as JsonObject).file_drift, false);
    const imported = service.workflowDagImport({ workflow_id: "imported", document: exported.document });
    assert.equal((imported.workflow as JsonObject).id, "imported");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("memory governance keeps policy, conflict replacement, expiry and consolidation auditable", async () => {
  const { root, store, service } = await fixture();
  try {
    service.knowledgeMemoryInstallBuiltins();
    const source = service.knowledgeSourceRegister({ source_id: "governance-source", kind: "custom", label: "governance", scope_kind: "project", scope_id: "p", locator: "local", content_digest: "sha256:governance", trust: "bounded", access: "proposal_only" }).source as JsonObject;
    const evidence = service.evidenceRecord({ evidence_id: "governance-evidence", source_type: "test", claim: "verified", confidence: "bounded" });
    service.memoryPolicySave({ mode: "off", updated_by: "operator" });
    assert.equal(service.memoryCandidatePropose({ source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", content: "disabled" }).status, "disabled");
    const governed = service.memoryPolicySave({ mode: "governed", min_confidence: "bounded", updated_by: "operator" }).policy as JsonObject;
    assert.equal((service.memoryPolicySave({ mode: "governed", min_confidence: "bounded", updated_by: "operator" }) as JsonObject).idempotent, true);
    const automatic = service.memoryCandidatePropose({ candidate_id: "automatic", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", content: "automatic", evidence_ids: [evidence.id] });
    assert.equal(automatic.auto_committed, true);
    assert.equal((automatic.memory as JsonObject).status, "active");
    assert.equal(governed.mode, "governed");
    service.memoryPolicySave({ mode: "propose", updated_by: "operator" });
    assert.throws(() => service.memoryPolicyGet({ policy_id: " " }), /empty/);
    const untrusted = service.knowledgeSourceRegister({ source_id: "untrusted-governance", kind: "custom", label: "untrusted", scope_kind: "project", scope_id: "p", locator: "local", content_digest: "sha256:untrusted", trust: "untrusted", access: "proposal_only" }).source as JsonObject;
    assert.throws(() => service.memoryCandidatePropose({ source_id: untrusted.id, kind: "preference", scope_kind: "project", scope_id: "p", content: "untrusted source" }), /unavailable/);
    store.create("memory_candidate", "null-conflict-seed", { status: "candidate", scope: { kind: "project", id: "p" }, topic: "seed", content_digest: "seed", conflict_ids: null });
    service.memoryCandidatePropose({ candidate_id: "seed-new", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "seed", content: "new seed", evidence_ids: [evidence.id] });
    const old = service.memoryCandidatePropose({ candidate_id: "drink-old", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "drink", content: "coffee", evidence_ids: [evidence.id] }).candidate as JsonObject;
    service.memoryCandidateReview({ candidate_id: old.id, decision: "approve", reviewer: "reviewer", reason: "evidence" });
    const oldMemory = service.memoryLedgerRememberApproved({ candidate_id: old.id }).memory as JsonObject;
    store.save("memory_ledger", String(oldMemory.id), { ...oldMemory, valid_until: "2030-01-01T00:00:00.000Z" });
    const sameValue = service.memoryCandidatePropose({ candidate_id: "drink-same", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "drink", content: "coffee", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.equal(sameValue.status, "candidate", "a matching active Ledger value is not a conflict");
    const newer = service.memoryCandidatePropose({ candidate_id: "drink-new", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "drink", content: "tea", evidence_ids: [evidence.id] }).candidate as JsonObject;
    assert.equal(newer.status, "conflict_pending");
    service.memoryConflictResolve({ candidate_id: newer.id, resolution: "supersede", actor: "reviewer", reason: "newer evidence" });
    service.memoryCandidateReview({ candidate_id: newer.id, decision: "approve", reviewer: "reviewer", reason: "evidence" });
    const replacement = service.memoryLedgerRememberApproved({ candidate_id: newer.id });
    assert.equal((replacement.superseded as JsonObject[])[0]!.id, oldMemory.id);
    assert.equal(store.get("memory_ledger", String(oldMemory.id)).status, "superseded");
    assert.equal((service.memoryLedgerRememberApproved({ candidate_id: newer.id }) as JsonObject).superseded instanceof Array, true);
    const expiring = service.memoryCandidatePropose({ candidate_id: "expired-candidate", source_id: source.id, kind: "working", scope_kind: "project", scope_id: "p", content: "soon gone", valid_until: "2020-01-01T00:00:00.000Z" }).candidate as JsonObject;
    assert.equal(((service.memoryExpirySweep({ now: "2030-01-01T00:00:00.000Z", limit: 1 }) as JsonObject).expired as JsonObject[]).some((item) => item.id === expiring.id), true);
    assert.throws(() => service.memoryExpirySweep({ limit: 0 }), /limit/);
    assert.equal(((service.memoryExpirySweep() as JsonObject).expired as JsonObject[]).length >= 0, true);
    const a = service.memoryCandidatePropose({ candidate_id: "consolidate-a", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "a", content: "one", evidence_ids: [evidence.id] }).candidate as JsonObject;
    const b = service.memoryCandidatePropose({ candidate_id: "consolidate-b", source_id: source.id, kind: "preference", scope_kind: "project", scope_id: "p", topic: "b", content: "two", evidence_ids: [evidence.id] }).candidate as JsonObject;
    service.memoryCandidateReview({ candidate_id: a.id, decision: "approve", reviewer: "reviewer", reason: "evidence" });
    service.memoryCandidateReview({ candidate_id: b.id, decision: "approve", reviewer: "reviewer", reason: "evidence" });
    assert.equal((service.memoryConsolidateGoverned({ consolidation_id: "governance-consolidation", candidate_ids: [a.id, b.id], summary: "summary" }) as JsonObject).idempotent, false);
    assert.match(String((service.memoryConsolidateGoverned({ candidate_ids: [a.id, b.id], summary: "summary again" }) as JsonObject).consolidation), /\[object Object\]/u);
    store.create("memory_candidate", "other-conflict", { status: "candidate", conflict_ids: null });
    store.create("memory_candidate", "missing-arrays", { status: "candidate", conflict_ids: ["other-conflict"] });
    assert.equal((service.memoryConflictResolve({ candidate_id: "missing-arrays", resolution: "dismiss", actor: "reviewer", reason: "cleanup" }).candidate as JsonObject).status, "rejected");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
test("a conflicting memory candidate names the records it clashes with, not just their ids", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-conflict-peers-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const service = new CraftService(store);
  try {
    service.scopeAliasBind({ scope_kind: "project", scope_id: "project:peers", alias_kind: "path", alias: root });
    service.knowledgeSourceRegister({ source_id: "peer-src", kind: "custom", label: "s", scope_kind: "project", scope_id: "peers",
      locator: "local", content_digest: "d", trust: "bounded", access: "proposal_only" });
    const evidence = service.evidenceRecord({ evidence_id: "peer-ev", source_type: "test", claim: "verified", confidence: "confirmed" }) as JsonObject;
    const base = { source_id: "peer-src", kind: "preference" as const, scope_kind: "project" as const, scope_id: "peers", topic: "indent", evidence_ids: [evidence.id] };
    service.memoryCandidatePropose({ ...base, candidate_id: "peer-a", content: "use spaces" });
    const second = service.memoryCandidatePropose({ ...base, candidate_id: "peer-b", content: "use tabs" }).candidate as JsonObject;
    assert.equal(second.status, "conflict_pending");
    const catalog = service.workbenchResourceCatalogView({ kind: "memory", limit: 50 }) as JsonObject;
    const row = (catalog.items as JsonObject[]).find((item) => item.id === "peer-b")!;
    const peers = row.conflict_peers as JsonObject[];
    assert.equal(peers.length, 1);
    assert.equal(peers[0]!.id, "peer-a");
    assert.equal(peers[0]!.content, "use spaces", "the decision must show what it overrides");
    assert.equal(peers[0]!.kind, "candidate");
    // That candidate was auto-committed to the ledger, so the page must report it
    // as live material and must not also list its ledger twin as a second rival.
    assert.equal(peers[0]!.committed, true);
    assert.equal(peers[0]!.status, "active", "a peer carries the status the decision actually affects");
    // A live ledger memory is a louder opponent than another draft candidate.
    service.memoryLedgerRemember({ memory_id: "live-indent", kind: "preference", scope_kind: "project", scope_id: "peers",
      project_root: root, source_id: "peer-src", topic: "indent", content: "tabs were banned here" });
    const againstLive = service.memoryCandidatePropose({ ...base, candidate_id: "peer-live", content: "tabs are fine now" }).candidate as JsonObject;
    const liveCatalog = service.workbenchResourceCatalogView({ kind: "memory", limit: 50 }) as JsonObject;
    const liveRow = (liveCatalog.items as JsonObject[]).find((item) => item.id === "peer-live")!;
    const livePeer = (liveRow.conflict_peers as JsonObject[]).find((peer) => peer.id === "live-indent")!;
    assert.equal(livePeer.kind, "memory");
    assert.equal(livePeer.status, "active", "the page can warn that a live memory is being overridden");
    assert.equal(livePeer.content, "tabs were banned here");
    // Conflict is recorded on both sides, so either record can be the one kept
    // and the person sees the same pair whichever row they open.
    const other = (catalog.items as JsonObject[]).find((item) => item.id === "peer-a")!;
    assert.deepEqual((other.conflict_peers as JsonObject[]).map((peer) => peer.id), ["peer-b"]);
    // A record with no conflict gets an empty list, never a self-reference.
    const lonely = service.memoryCandidatePropose({ source_id: "peer-src", kind: "working", scope_kind: "project",
      scope_id: "peers", topic: "unrelated", content: "solo note", evidence_ids: [evidence.id], candidate_id: "peer-c" }).candidate as JsonObject;
    const after = service.workbenchResourceCatalogView({ kind: "memory", limit: 50 }) as JsonObject;
    const lonelyRow = (after.items as JsonObject[]).find((item) => item.id === lonely.id)!;
    assert.deepEqual(lonelyRow.conflict_peers, []);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("the memory page lists live governed memories, not only drafts and candidates", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-ledger-list-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const service = new CraftService(store);
  try {
    service.scopeAliasBind({ scope_kind: "project", scope_id: "project:listed", alias_kind: "path", alias: root });
    service.knowledgeSourceRegister({ source_id: "list-src", kind: "custom", label: "s", scope_kind: "project", scope_id: "listed",
      locator: "local", content_digest: "d", trust: "bounded", access: "proposal_only" });
    service.memoryLedgerRemember({ memory_id: "live-1", kind: "preference", scope_kind: "project", scope_id: "listed",
      project_root: root, source_id: "list-src", content: "the repo uses pnpm" });
    const catalog = service.workbenchResourceCatalogView({ kind: "memory", limit: 50 }) as JsonObject;
    const live = (catalog.items as JsonObject[]).find((item) => item.id === "live-1");
    assert.ok(live, "an approved memory must appear on the page");
    assert.equal(live!.content, "the repo uses pnpm");
    assert.equal(live!.status, "active");
    assert.equal(live!.governed, true, "the row is marked as ledger-governed material");
    // Retired history stays out of the default view but remains reachable.
    const version = Number(store.get("memory_ledger", "live-1").version);
    service.memoryLedgerTransition({ memory_id: "live-1", expected_version: version, status: "revoked", reason: "no longer true" });
    const after = service.workbenchResourceCatalogView({ kind: "memory", limit: 50 }) as JsonObject;
    assert.equal((after.items as JsonObject[]).find((item) => item.id === "live-1"), undefined);
    const withHistory = service.workbenchResourceCatalogView({ kind: "memory", limit: 50, include_history: true }) as JsonObject;
    assert.ok((withHistory.items as JsonObject[]).find((item) => item.id === "live-1"), "history is still reachable");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
