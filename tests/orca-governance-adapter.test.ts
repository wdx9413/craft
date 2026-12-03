import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { openOrcaGovernanceContext, orcaProjectScope, recordOrcaFeedback, resolveOrcaWorktree } from "../core/orca-governance-adapter.ts";
import { accumulateCandidate, promoteProject } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import type { EvaluationVerdict, GovernanceRecord } from "../core/self-evolution/types.ts";

function verdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:orca",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:orca",
    evidence_digest: `sha256:${"c".repeat(64)}`,
    evaluated_at: "2026-11-29T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

function seededProject(root: string): { repo: string; paths: ReturnType<typeof craftPaths>; candidate: GovernanceRecord } {
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const paths = craftPaths(join(root, "data"));
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, repo) });
  const canonical = orcaProjectScope(repo).project_ids![0]!;
  const candidate = accumulateCandidate(store, {
    asset_kind: "rule",
    asset_ref: { kind: "artifact", id: "artifact:orca", version: 1, digest: "sha256:orca" },
    content_digest: "sha256:orca",
    scenario_key: "project-convention",
    scope_envelope: { visibility: "project", project_ids: [canonical] },
  });
  promoteProject(store, { candidate_id: candidate.id, verdict: verdict(candidate) });
  return { repo, paths, candidate };
}

test("Orca worktree resolves to the same canonical scope and content-free receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-orca-adapter-"));
  try {
    const { repo, paths, candidate } = seededProject(root);
    const runner = { run: async () => ({ result: { worktree: { path: repo, branch: "main", id: "wt-1" } } }) };
    const worktree = await resolveOrcaWorktree(runner, root);
    assert.equal(worktree.path, repo);
    assert.equal(worktree.branch, "main");

    const opened = openOrcaGovernanceContext(paths, worktree.path, "project-convention");
    assert.equal(opened.receipt.entries.length, 1);
    assert.equal(opened.receipt.entries[0]?.id, candidate.id);
    assert.equal(opened.receipt.entries[0]?.status, "project_current");
    assert.equal(opened.receipt.entries[0]?.digest, candidate.content_digest);
    assert.equal(JSON.stringify(opened.receipt).includes("statement"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Orca feedback stays receipt-bound and reaches project_confirmed after two independent uses", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-orca-feedback-"));
  try {
    const { repo, paths, candidate } = seededProject(root);
    const first = recordOrcaFeedback(paths, repo, {
      candidate_id: candidate.id,
      asset_ref: candidate.asset_ref,
      receipt_id: "receipt:orca:1",
      session_id: "session:orca:1",
      task_id: "task:orca:1",
      turn_id: "turn:1",
      evidence_ref: "evidence:orca:1",
      status: "confirmed",
    });
    assert.equal(first.status, "project_current");

    const second = recordOrcaFeedback(paths, repo, {
      candidate_id: candidate.id,
      asset_ref: candidate.asset_ref,
      receipt_id: "receipt:orca:2",
      session_id: "session:orca:2",
      task_id: "task:orca:2",
      turn_id: "turn:2",
      evidence_ref: "evidence:orca:2",
      status: "confirmed",
    });
    assert.equal(second.status, "project_confirmed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Orca adapter fails closed on malformed CLI output and missing receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-orca-invalid-"));
  try {
    const { repo, paths, candidate } = seededProject(root);
    await assert.rejects(
      resolveOrcaWorktree({ run: async () => ({ result: {} }) }, root),
      /did not return a worktree path/u,
    );
    assert.equal(openOrcaGovernanceContext(paths, repo, "other").receipt.entries.length, 0);
    assert.throws(() => recordOrcaFeedback(paths, repo, {
      candidate_id: candidate.id,
      asset_ref: candidate.asset_ref,
      receipt_id: "",
      session_id: "s",
      task_id: "t",
      turn_id: "u",
      evidence_ref: "e",
      status: "confirmed",
    }), /receipt_id/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
