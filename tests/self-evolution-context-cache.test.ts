import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { orcaProjectScope } from "../core/orca-governance-adapter.ts";
import { accumulateCandidate, promoteProject } from "../core/self-evolution/governance.ts";
import { clearSelfEvolutionContextCache, selfEvolutionLookupForContext } from "../core/self-evolution/tools.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import type { EvaluationVerdict, GovernanceRecord } from "../core/self-evolution/types.ts";

function verdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:cache",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:cache",
    evidence_digest: `sha256:${"f".repeat(64)}`,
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

function seed(root: string): { repo: string; paths: ReturnType<typeof craftPaths>; scope: { kind: "project"; id: string } } {
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const paths = craftPaths(join(root, "data"));
  const canonical = orcaProjectScope(repo).project_ids![0]!;
  return { repo, paths, scope: { kind: "project", id: canonical } };
}

test("context lookup caches by file mtime and invalidates after a governance write", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-context-cache-"));
  try {
    const { repo, paths, scope } = seed(root);
    const file = projectGovernancePath(paths, repo);
    const store = new FileGovernanceStore({ filePath: file });
    const first = accumulateCandidate(store, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: "artifact:cache-1", version: 1, digest: "sha256:cache-1" },
      content_digest: "sha256:cache-1",
      scenario_key: "general",
      scope_envelope: { visibility: "project", project_ids: [scope.id] },
    });
    promoteProject(store, { candidate_id: first.id, verdict: verdict(first) });

    const args = { project_root: repo, scope, scenario_key: "general" };
    const a = selfEvolutionLookupForContext(paths, args);
    const b = selfEvolutionLookupForContext(paths, args);
    assert.equal(a, b, "same mtime returns the cached projection object");
    assert.equal((a.entries as unknown[]).length, 1);

    await new Promise(resolve => setTimeout(resolve, 20));
    const second = accumulateCandidate(store, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: "artifact:cache-2", version: 1, digest: "sha256:cache-2" },
      content_digest: "sha256:cache-2",
      scenario_key: "general",
      scope_envelope: { visibility: "project", project_ids: [scope.id] },
    });
    promoteProject(store, { candidate_id: second.id, verdict: verdict(second) });
    const c = selfEvolutionLookupForContext(paths, args);
    assert.notEqual(c, a);
    assert.equal((c.entries as unknown[]).length, 2);
    clearSelfEvolutionContextCache();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("context lookup returns an empty projection when no governance file exists", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-context-cache-empty-"));
  try {
    const { repo, paths, scope } = seed(root);
    const result = selfEvolutionLookupForContext(paths, { project_root: repo, scope, scenario_key: "general" });
    assert.deepEqual(result.entries, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
