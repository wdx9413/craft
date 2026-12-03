import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { accumulateCandidate, promoteProject } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import { GOVERNANCE_KIND, globalGovernancePath } from "../core/self-evolution/storage.ts";
import type { EvaluationVerdict, GovernanceRecord } from "../core/self-evolution/types.ts";

function verdictFor(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:context-open",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:context-open",
    evidence_digest: `sha256:${"a".repeat(64)}`,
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

test("context open returns a content-free self-evolution receipt for the canonical project", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-self-evolution-open-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const service = new CraftService(store);
    const canonical = (service.scopeIdentityResolveProject({ project_root: repo }).identity as { canonical_scope: { kind: "project"; id: string } }).canonical_scope;
    const scopeEnvelope = { visibility: "project" as const, project_ids: [canonical.id] };
    const governance = new FileGovernanceStore({ filePath: projectGovernancePath(store.paths, repo) });
    const candidate = accumulateCandidate(governance, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: "artifact:context-open", version: 1, digest: "sha256:context-open" },
      content_digest: "sha256:context-open",
      scenario_key: "general",
      scope_envelope: scopeEnvelope,
    });
    promoteProject(governance, { candidate_id: candidate.id, verdict: verdictFor(candidate) });

    const response = await service.contextOpen({ project_root: repo, query: "alpha", include_codebase: false, self_evolution_scenario_key: "general" });
    const receipt = response.self_evolution as { entries: Array<{ id: string; status: string }> };
    assert.equal(receipt.entries.length, 1);
    assert.equal(receipt.entries[0]?.id, candidate.id);
    assert.equal(receipt.entries[0]?.status, "project_current");
    assert.equal(JSON.stringify(receipt).includes("statement"), false);

    const otherScenario = await service.contextOpen({ project_root: repo, query: "alpha", include_codebase: false, self_evolution_scenario_key: "other" });
    assert.deepEqual((otherScenario.self_evolution as { entries: unknown[] }).entries, []);

    const global = new FileGovernanceStore({ filePath: globalGovernancePath(store.paths) });
    global.create(GOVERNANCE_KIND, "global-shared", {
      id: "global-shared",
      asset_kind: "fact",
      asset_ref: { kind: "artifact", id: "artifact:global", version: 1, digest: "sha256:global" },
      content_digest: "sha256:global",
      scenario_key: "shared",
      domain: "knowledge",
      scope_envelope: { visibility: "global" },
      status: "global_current",
      version: 1,
      source_refs: [],
      evidence_refs: [],
      evaluation_refs: [],
      promotion_refs: [],
      history: [],
      feedback: [],
      created_at: "2026-11-29T00:00:00.000Z",
      updated_at: "2026-11-29T00:00:00.000Z",
    });
    const localOnly = await service.contextOpen({ project_root: repo, query: "alpha", include_codebase: false, self_evolution_scenario_key: "shared" });
    assert.deepEqual((localOnly.self_evolution as { entries: unknown[] }).entries, []);
    const withGlobal = await service.contextOpen({ project_root: repo, query: "alpha", include_codebase: false, include_global: true, self_evolution_scenario_key: "shared" });
    assert.equal((withGlobal.self_evolution as { entries: unknown[] }).entries.length, 1);

    const otherRepo = join(root, "other");
    mkdirSync(otherRepo);
    execFileSync("git", ["-C", otherRepo, "init", "-q"]);
    const isolated = await service.contextOpen({ project_root: otherRepo, query: "alpha", include_codebase: false, self_evolution_scenario_key: "general" });
    assert.deepEqual((isolated.self_evolution as { entries: unknown[] }).entries, []);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
