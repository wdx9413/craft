import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readLearningWorkerProgress, recordLearningWorkerProgress } from "../core/learning-worker-progress.ts";

test("worker progress records only bounded content-free stage summaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-worker-progress-"));
  try {
    await recordLearningWorkerProgress(root, "experience", { insight_capture: { status: "candidate_saved", body: "private-source" },
      recovery_capture: { status: "waiting_for_source" }, terminal_retry: { failure_kind: "StorageError" }, tool_retry: { status: "disabled" } });
    const result = readLearningWorkerProgress(root, "experience", process.pid)!;
    assert.deepEqual(result.stages, { insight: "processed", recovery: "waiting", terminal_retry: "failed", tool_retry: "disabled" });
    assert.equal(result.recorded_pid_matches_lock, true);
    assert.equal(result.owner_identity_verified, false);
    assert(!JSON.stringify(result).includes("private-source"));
    assert.equal(readLearningWorkerProgress(root, "experience", process.pid + 1)!.recorded_pid_matches_lock, false);
    await recordLearningWorkerProgress(root, "knowledge", {});
    assert.equal(readLearningWorkerProgress(root, "knowledge"), null);
    await recordLearningWorkerProgress(root, "knowledge", { knowledge: { task_candidates: { skipped: true }, evaluation_cases: { status: "not_due" },
      classification: { processed: 2 }, session_adjudication: { status: "unrecognized" } } });
    assert.deepEqual(readLearningWorkerProgress(root, "knowledge")!.stages, { candidates: "skipped", evaluation: "idle", classification: "processed", adjudication: "unknown" });
    await recordLearningWorkerProgress(root, "knowledge", { knowledge: { session_adjudication: [] } });
    assert.deepEqual(readLearningWorkerProgress(root, "knowledge")!.stages, { adjudication: "unknown" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("progress diagnostics reject malformed, oversized and linked files", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-worker-progress-invalid-"));
  const file = join(root, "learning-worker-experience.progress.json");
  try {
    assert.equal(readLearningWorkerProgress(root, "experience"), null);
    for (const text of ["{", "x".repeat(4097), JSON.stringify({ schema: "craft.learning-worker-progress.v1", pid: 0, updated_at: "invalid", stages: {} })]) {
      await writeFile(file, text); assert.equal(readLearningWorkerProgress(root, "experience"), null);
    }
    await writeFile(file, JSON.stringify({ schema: "craft.learning-worker-progress.v1", pid: 1, updated_at: "2026-01-01T00:00:00.000Z", stages: { insight: "failed", other: "failed", recovery: "bogus" } }));
    assert.deepEqual(readLearningWorkerProgress(root, "experience")!.stages, { insight: "failed" });
    await rm(file); await symlink(join(root, "missing"), file);
    assert.equal(readLearningWorkerProgress(root, "experience"), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});
