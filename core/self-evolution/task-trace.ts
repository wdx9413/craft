import { createHash } from "node:crypto";
import type { ArtifactRef, AssetKind, JsonObject, ScopeEnvelope, TaskTrace, TaskTraceStep } from "./types.ts";
import { normalizeScope } from "./world-model.ts";

const SOURCE_KINDS = new Set(["user_statement", "document", "tool_trace", "failure", "approval"]);
const STEP_KINDS = new Set(["tool", "command", "ui_action", "edit"]);
const OUTCOMES = new Set(["passed", "failed", "unknown"]);
const VERIFIER_KINDS = new Set(["test", "command", "page_assertion", "human_review", "external"]);
const ARTIFACT_KINDS = new Set(["script", "screenshot", "dom", "diff", "test_report", "document"]);

function text(value: unknown, field: string, max = 2_000): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  const result = value.trim();
  if (result.length > max) throw new Error(`${field} exceeds ${max} characters`);
  return result;
}

function object(value: unknown, field: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as JsonObject;
}

function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value;
}

function strings(value: unknown, field: string): string[] {
  return array(value ?? [], field).map((item, index) => text(item, `${field}[${index}]`, 500));
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function normalizeStep(value: unknown, index: number): TaskTraceStep {
  const input = object(value, `steps[${index}]`);
  const kind = text(input.kind, `steps[${index}].kind`, 30);
  if (!STEP_KINDS.has(kind)) throw new Error(`steps[${index}].kind is unsupported`);
  const outcome = text(input.outcome, `steps[${index}].outcome`, 20);
  if (!OUTCOMES.has(outcome)) throw new Error(`steps[${index}].outcome is unsupported`);
  const artifacts: ArtifactRef[] = input.artifact_refs === undefined ? [] : array(input.artifact_refs, `steps[${index}].artifact_refs`).map((item, artifactIndex) => {
    const artifact = object(item, `steps[${index}].artifact_refs[${artifactIndex}]`);
    const artifactKind = text(artifact.kind, `steps[${index}].artifact_refs[${artifactIndex}].kind`, 30);
    if (!ARTIFACT_KINDS.has(artifactKind)) throw new Error("artifact kind is unsupported");
    return {
      kind: artifactKind as ArtifactRef["kind"],
      ref: text(artifact.ref, "artifact.ref", 2_000),
      digest: text(artifact.digest, "artifact.digest", 300),
      ...(artifact.runtime === undefined ? {} : { runtime: text(artifact.runtime, "artifact.runtime", 200) }),
      ...(artifact.entrypoint === undefined ? {} : { entrypoint: text(artifact.entrypoint, "artifact.entrypoint", 500) }),
    };
  });
  return {
    kind: kind as TaskTraceStep["kind"],
    name: text(input.name, `steps[${index}].name`, 300),
    ...(input.input_digest === undefined ? {} : { input_digest: text(input.input_digest, `steps[${index}].input_digest`, 300) }),
    outcome: outcome as TaskTraceStep["outcome"],
    ...(artifacts.length ? { artifact_refs: artifacts } : {}),
  };
}

function normalizeArtifacts(value: unknown): TaskTrace["artifacts"] {
  return array(value ?? [], "artifacts").map((item, index) => {
    const artifact = object(item, `artifacts[${index}]`);
    const kind = text(artifact.kind, `artifacts[${index}].kind`, 30);
    if (!ARTIFACT_KINDS.has(kind)) throw new Error(`artifacts[${index}].kind is unsupported`);
    return {
      kind: kind as TaskTrace["artifacts"][number]["kind"],
      ref: text(artifact.ref, `artifacts[${index}].ref`, 2_000),
      digest: text(artifact.digest, `artifacts[${index}].digest`, 300),
      ...(artifact.runtime === undefined ? {} : { runtime: text(artifact.runtime, `artifacts[${index}].runtime`, 200) }),
      ...(artifact.entrypoint === undefined ? {} : { entrypoint: text(artifact.entrypoint, `artifacts[${index}].entrypoint`, 500) }),
    };
  });
}

function normalizeVerifier(value: unknown): TaskTrace["verifier"] {
  const verifier = object(value, "verifier");
  const kind = text(verifier.kind, "verifier.kind", 30);
  if (!VERIFIER_KINDS.has(kind)) throw new Error("verifier.kind is unsupported");
  const outcome = text(verifier.outcome, "verifier.outcome", 20);
  if (!OUTCOMES.has(outcome)) throw new Error("verifier.outcome is unsupported");
  return {
    kind: kind as TaskTrace["verifier"]["kind"],
    outcome: outcome as TaskTrace["verifier"]["outcome"],
    ...(verifier.evidence_ref === undefined ? {} : { evidence_ref: text(verifier.evidence_ref, "verifier.evidence_ref", 2_000) }),
  };
}

export function normalizeTaskTrace(value: unknown): TaskTrace {
  const input = object(value, "task_trace");
  const sourceKind = text(input.source_kind, "source_kind", 30);
  if (!SOURCE_KINDS.has(sourceKind)) throw new Error("source_kind is unsupported");
  const steps = array(input.steps ?? [], "steps").map(normalizeStep);
  const scope = normalizeScope(input.scope);
  const worldInput = input.world_context === undefined ? null : object(input.world_context, "world_context");
  const worldKeys = ["device_id", "device_runtime_id", "application_instance_id", "system_id", "surface_id", "page_id"] as const;
  const worldContext: TaskTrace["world_context"] = worldInput === null ? undefined : (() => {
    const result: Record<string, unknown> = {};
    for (const key of worldKeys) if (worldInput[key] !== undefined) result[key] = text(worldInput[key], `world_context.${key}`, 300);
    if (worldInput.network_ids !== undefined) {
      result.network_ids = strings(worldInput.network_ids, "world_context.network_ids");
    }
    return result as TaskTrace["world_context"];
  })();
  return {
    goal: text(input.goal, "goal", 2_000),
    source_kind: sourceKind as TaskTrace["source_kind"],
    steps,
    artifacts: normalizeArtifacts(input.artifacts),
    ...(worldContext ? { world_context: worldContext } : {}),
    verifier: normalizeVerifier(input.verifier),
    user_corrections: strings(input.user_corrections, "user_corrections"),
    approvals: strings(input.approvals, "approvals"),
    scope,
    session_id: text(input.session_id, "session_id", 500),
    task_id: text(input.task_id, "task_id", 500),
  };
}


export function deriveAssetKind(trace: TaskTrace): AssetKind {
  const hasFailedStep = trace.steps.some((step) => step.outcome === "failed");
  const hasScript = trace.artifacts.some((artifact) => artifact.kind === "script")
    || trace.steps.some((step) => (step.artifact_refs ?? []).some((artifact) => artifact.kind === "script"));
  if (trace.source_kind === "failure" || hasFailedStep || trace.verifier.outcome === "failed") return "diagnostic";
  if (trace.verifier.kind === "page_assertion") return "acceptance";
  if (trace.source_kind === "approval" || trace.approvals.length > 0) return "decision";
  if (hasScript && trace.steps.length === 0) return "script_artifact";
  if (trace.steps.length > 0) return "procedure";
  return "note";
}

export function traceFeatures(trace: TaskTrace): Readonly<Record<string, readonly string[]>> {
  const unique = (values: readonly string[]): string[] => [...new Set(values.filter(Boolean))];
  const stepKinds = (kind: TaskTraceStep["kind"]): string[] => trace.steps.filter((step) => step.kind === kind).map((step) => step.name);
  return {
    asset_kind: [deriveAssetKind(trace)],
    source_kind: [trace.source_kind],
    tool_family: unique(trace.steps.map((step) => step.name)),
    command_kind: unique(stepKinds("command")),
    ui_action: unique(stepKinds("ui_action")),
    artifact_kind: unique(trace.artifacts.map((artifact) => artifact.kind)),
    test_outcome: [trace.verifier.outcome],
    runtime_kind: unique(trace.artifacts.map((artifact) => artifact.runtime).filter((value): value is string => Boolean(value))),
    file_glob: unique(trace.artifacts.map((artifact) => artifact.ref)),
  };
}

export function traceDigest(trace: TaskTrace): string {
  return digest(trace);
}

export function traceScope(trace: TaskTrace): ScopeEnvelope {
  return trace.scope;
}
