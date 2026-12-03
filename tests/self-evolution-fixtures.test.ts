import assert from "node:assert/strict";
import test from "node:test";
import type { ScopeEnvelope } from "../core/self-evolution/types.ts";
import { deriveAssetKind, normalizeTaskTrace } from "../core/self-evolution/task-trace.ts";

const scope: ScopeEnvelope = { visibility: "project", project_ids: ["project:fixture"] };

function trace(overrides: Record<string, unknown>): ReturnType<typeof normalizeTaskTrace> {
  return normalizeTaskTrace({
    goal: "bounded fixture",
    source_kind: "tool_trace",
    scope,
    session_id: "session-fixture",
    task_id: "task-fixture",
    steps: [],
    artifacts: [],
    verifier: { kind: "external", outcome: "unknown" },
    ...overrides,
  });
}

test("four reusable asset families route by structure and survive paraphrased goals", () => {
  const decisionA = trace({ goal: "确认采用方案 A", source_kind: "approval", approvals: ["approved"] });
  const decisionB = trace({ goal: "这个产品决定已经拍板", source_kind: "approval", approvals: ["signed-off"] });
  assert.equal(deriveAssetKind(decisionA), "decision");
  assert.equal(deriveAssetKind(decisionB), "decision");

  const operationA = trace({
    goal: "后台下单流程",
    steps: [{ kind: "ui_action", name: "click", outcome: "passed" }, { kind: "ui_action", name: "fill", outcome: "passed" }],
  });
  const operationB = trace({
    goal: "另一套完全不同的自然语言描述",
    steps: [{ kind: "ui_action", name: "open", outcome: "passed" }],
  });
  assert.equal(deriveAssetKind(operationA), "procedure");
  assert.equal(deriveAssetKind(operationB), "procedure");

  const acceptanceA = trace({
    goal: "页面验收",
    artifacts: [{ kind: "script", ref: "artifact:accept-a", digest: "sha256:a" }],
    verifier: { kind: "page_assertion", outcome: "passed", evidence_ref: "evidence:a" },
  });
  const acceptanceB = trace({
    goal: "another wording",
    steps: [{ kind: "ui_action", name: "assert", outcome: "passed" }],
    artifacts: [{ kind: "dom", ref: "artifact:dom:b", digest: "sha256:b" }],
    verifier: { kind: "page_assertion", outcome: "passed", evidence_ref: "evidence:b" },
  });
  assert.equal(deriveAssetKind(acceptanceA), "acceptance");
  assert.equal(deriveAssetKind(acceptanceB), "acceptance");

  const diagnosticA = trace({
    goal: "排查失败",
    steps: [{ kind: "command", name: "check", outcome: "failed" }],
    artifacts: [{ kind: "script", ref: "artifact:diag-a", digest: "sha256:a" }],
    verifier: { kind: "external", outcome: "failed" },
  });
  const diagnosticB = trace({
    goal: "不同的描述词不应影响分类",
    steps: [{ kind: "command", name: "inspect", outcome: "failed" }],
    artifacts: [{ kind: "script", ref: "artifact:diag-b", digest: "sha256:b" }],
    verifier: { kind: "external", outcome: "failed" },
  });
  assert.equal(deriveAssetKind(diagnosticA), "diagnostic");
  assert.equal(deriveAssetKind(diagnosticB), "diagnostic");
});
