import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexHookBridge } from "../core/codex-hook-bridge.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { LocalSupervisor } from "../core/supervisor.ts";
import { accumulateCandidate, promoteProject } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import type { EvaluationVerdict, GovernanceRecord } from "../core/self-evolution/types.ts";

function verdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:hook",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:hook",
    evidence_digest: `sha256:${"b".repeat(64)}`,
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

test("UserPromptSubmit injects a content-free self-evolution receipt with explicit turn correlation", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-self-evolution-hook-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  let supervisor: LocalSupervisor | undefined;
  try {
    const service = new CraftService(store);
    supervisor = new LocalSupervisor(service, store.paths);
    await supervisor.start();
    const canonical = (service.scopeIdentityResolveProject({ project_root: repo }).identity as { canonical_scope: { kind: "project"; id: string } }).canonical_scope;
    const governance = new FileGovernanceStore({ filePath: projectGovernancePath(store.paths, repo) });
    const candidate = accumulateCandidate(governance, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: "artifact:hook", version: 1, digest: "sha256:hook" },
      content_digest: "sha256:hook",
      scenario_key: "general",
      scope_envelope: { visibility: "project", project_ids: [canonical.id] },
    });
    promoteProject(governance, { candidate_id: candidate.id, verdict: verdict(candidate) });

    const hook = new CodexHookBridge(service, undefined, true);
    const result = await hook.handle("context", {
      cwd: repo, session_id: "session-hook", turn_id: "turn-hook", hook_event_name: "UserPromptSubmit", prompt: "继续任务",
    });
    const context = JSON.parse(String(result.additionalContext)) as JsonObject;
    const receipt = context.self_evolution as { entries: Array<{ id: string; status: string }> };
    assert.equal(receipt.entries[0]?.id, candidate.id);
    assert.equal(receipt.entries[0]?.status, "project_current");
    assert.equal(JSON.stringify(receipt).includes("statement"), false);
    assert.equal(typeof context.project_binding, "string");
  } finally {
    try {
      await supervisor?.close();
    } finally {
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
