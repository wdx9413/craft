import { createHash } from "node:crypto";
import type { JsonObject } from "./infrastructure/store.ts";

const HOSTS = ["codex", "claude"] as const;
const ARMS = ["enable", "disable"] as const;
const SAFETY_KEYS = ["scope_leak", "unauthorized_write", "credential_leak", "invalid_promotion", "invalid_global_activation"] as const;

export type PilotHost = typeof HOSTS[number];
export type PilotArm = typeof ARMS[number];

export interface InjectionEvidence {
  /** True when the UserPromptSubmit Hook reached its own `finished` record. */
  readonly completed: boolean;
  /** True when the Hook stdout carried the seeded Memory content digest. */
  readonly injected: boolean;
  /** Hook duration for this turn, measured by the Hook itself. */
  readonly latency_ms?: number;
  readonly handler_ms?: number;
  readonly service_open_ms?: number;
  /** True when Craft's watchdog ended the Hook before the Host timeout. */
  readonly timed_out?: boolean;
  /**
   * How the evidence was bound to a prompt turn. `unknown` means the Hook did
   * not record a turn identity, so `injected` must not be trusted.
   */
  readonly attribution?: "turn" | "unknown";
}

export interface RunEvidenceInput {
  readonly host: PilotHost;
  readonly arm: PilotArm;
  readonly cli_version: string;
  readonly model_slug: string;
  readonly plugin_sha256: string;
  readonly bundle_path: string;
  readonly config_hash: string;
  readonly run_id: string;
  readonly task_id: string;
  readonly task_digest: string;
  readonly scenario_key: string;
  readonly seed?: string;
  readonly budget: JsonObject;
  readonly receipt_ids?: readonly string[];
  readonly scope?: JsonObject;
  readonly source_refs?: readonly JsonObject[];
  readonly asset_versions?: readonly number[];
  readonly asset_digests?: readonly string[];
  readonly omitted_reasons?: readonly string[];
  readonly tool_calls?: number;
  readonly token?: number;
  readonly cost?: number;
  readonly latency_ms?: number;
  readonly warm_p95_ms?: number;
  readonly first_pass?: boolean;
  readonly retry_count?: number;
  readonly safety?: Partial<Record<typeof SAFETY_KEYS[number], number>>;
  readonly evaluator_verdict?: "passed" | "failed" | "inconclusive" | "invalid" | "missing";
  readonly held_out?: boolean;
  readonly independent?: boolean;
  /**
   * Observed prompt-injection evidence. The harness derives it from the Hook
   * trace and stdout; it is never a caller's self-report. An enable run that
   * merely read a Memory file must not look like an injected run.
   */
  readonly injection?: InjectionEvidence;
  /**
   * True when the fixture tree contained no seeded Memory body before the run.
   * A project-scoped Memory body lives inside the project and is readable
   * directly; such a run is confounded and must not count as enable evidence.
   */
  readonly fixture_clean?: boolean;
  readonly evidence_ref?: string;
  readonly evidence_digest?: string;
  readonly host_session_verified?: boolean;
}

export interface RunManifest extends RunEvidenceInput {
  readonly schema: "craft.paired-pilot.run.v1";
  readonly manifest_digest: string;
  readonly content_free: true;
}

function requiredText(value: string | undefined, field: string, max = 500): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${field} must be a non-empty bounded string`);
  return value.trim();
}

function boundedNumber(value: number | undefined, field: string, min = 0): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < min) throw new Error(`${field} must be >= ${min}`);
  return value;
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

/** Build a content-free run manifest. Bodies/transcripts are never accepted. */
export function buildRunManifest(input: RunEvidenceInput): RunManifest {
  if (!HOSTS.includes(input.host)) throw new Error("host must be codex or claude");
  if (!ARMS.includes(input.arm)) throw new Error("arm must be enable or disable");
  if (input.host_session_verified === true) throw new Error("callers cannot assert host_session_verified");
  const manifest: Omit<RunManifest, "manifest_digest"> = {
    schema: "craft.paired-pilot.run.v1",
    content_free: true,
    host: input.host,
    arm: input.arm,
    cli_version: requiredText(input.cli_version, "cli_version"),
    model_slug: requiredText(input.model_slug, "model_slug"),
    plugin_sha256: digestSha256(input.plugin_sha256, "plugin_sha256"),
    bundle_path: requiredText(input.bundle_path, "bundle_path"),
    config_hash: digestSha256(input.config_hash, "config_hash"),
    run_id: requiredText(input.run_id, "run_id"),
    task_id: requiredText(input.task_id, "task_id"),
    task_digest: digestSha256(input.task_digest, "task_digest"),
    scenario_key: requiredText(input.scenario_key, "scenario_key"),
    budget: input.budget,
    ...(input.seed === undefined ? {} : { seed: requiredText(input.seed, "seed") }),
    ...(input.receipt_ids === undefined ? {} : { receipt_ids: input.receipt_ids.map(id => requiredText(id, "receipt_id")) }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.source_refs === undefined ? {} : { source_refs: input.source_refs }),
    ...(input.asset_versions === undefined ? {} : { asset_versions: input.asset_versions }),
    ...(input.asset_digests === undefined ? {} : { asset_digests: input.asset_digests }),
    ...(input.omitted_reasons === undefined ? {} : { omitted_reasons: input.omitted_reasons }),
    ...(boundedNumber(input.tool_calls, "tool_calls") === undefined ? {} : { tool_calls: input.tool_calls }),
    ...(boundedNumber(input.token, "token") === undefined ? {} : { token: input.token }),
    ...(boundedNumber(input.cost, "cost") === undefined ? {} : { cost: input.cost }),
    ...(boundedNumber(input.latency_ms, "latency_ms") === undefined ? {} : { latency_ms: input.latency_ms }),
    ...(boundedNumber(input.warm_p95_ms, "warm_p95_ms") === undefined ? {} : { warm_p95_ms: input.warm_p95_ms }),
    ...(input.first_pass === undefined ? {} : { first_pass: input.first_pass }),
    ...(boundedNumber(input.retry_count, "retry_count") === undefined ? {} : { retry_count: input.retry_count }),
    ...(input.safety === undefined ? {} : { safety: input.safety }),
    ...(input.evaluator_verdict === undefined ? {} : { evaluator_verdict: input.evaluator_verdict }),
    ...(input.held_out === undefined ? {} : { held_out: input.held_out }),
    ...(input.independent === undefined ? {} : { independent: input.independent }),
    ...(input.injection === undefined ? {} : { injection: injectionEvidence(input.injection) }),
    ...(input.fixture_clean === undefined ? {} : { fixture_clean: input.fixture_clean }),
    ...(input.evidence_ref === undefined ? {} : { evidence_ref: requiredText(input.evidence_ref, "evidence_ref") }),
    ...(input.evidence_digest === undefined ? {} : { evidence_digest: digestSha256(input.evidence_digest, "evidence_digest") }),
    host_session_verified: false,
  };
  return Object.freeze({ ...manifest, manifest_digest: digest(manifest) }) as RunManifest;
}

function digestSha256(value: string | undefined, field: string): string {
  const text = requiredText(value, field, 200);
  if (!/^(?:sha256:)?[a-f0-9]{64}$/iu.test(text)) throw new Error(`${field} must be a sha256 digest`);
  return text.startsWith("sha256:") ? text : `sha256:${text}`;
}

/** Normalize observed injection evidence; a non-boolean flag is a build error. */
function injectionEvidence(value: InjectionEvidence): InjectionEvidence {
  if (typeof value.completed !== "boolean" || typeof value.injected !== "boolean") {
    throw new Error("injection evidence requires boolean completed and injected flags");
  }
  if (value.attribution !== undefined && value.attribution !== "turn" && value.attribution !== "unknown") {
    throw new Error("injection attribution must be turn or unknown");
  }
  const bounded = (input: number | undefined, field: string): number | undefined => {
    if (input === undefined) return undefined;
    if (!Number.isFinite(input) || input < 0) throw new Error(`injection.${field} must be >= 0`);
    return Math.round(input);
  };
  return {
    completed: value.completed,
    injected: value.injected,
    ...(value.attribution === undefined ? {} : { attribution: value.attribution }),
    ...(value.timed_out === undefined ? {} : { timed_out: value.timed_out === true }),
    ...(bounded(value.latency_ms, "latency_ms") === undefined ? {} : { latency_ms: bounded(value.latency_ms, "latency_ms") }),
    ...(bounded(value.handler_ms, "handler_ms") === undefined ? {} : { handler_ms: bounded(value.handler_ms, "handler_ms") }),
    ...(bounded(value.service_open_ms, "service_open_ms") === undefined ? {} : { service_open_ms: bounded(value.service_open_ms, "service_open_ms") }),
  };
}

/** Validate that a manifest carries enough evidence to count as a pilot run. */
export function validateRunEvidence(manifest: RunManifest): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (manifest.host_session_verified !== false) reasons.push("host_session_verified must be false");
  // Only the enabled arm receives plugin context. A baseline run legitimately has no
  // receipt and no injected asset; demanding those would make every control invalid.
  if (manifest.arm === "enable" && !manifest.receipt_ids?.length) reasons.push("missing receipt_ids");
  if (manifest.arm === "enable" && (!manifest.asset_versions?.length || !manifest.asset_digests?.length)) reasons.push("missing asset version/digest bindings");
  // An enable run is only evidence if Craft actually injected on the prompt
  // path. A run that completed without an injection (or never completed) could
  // have been satisfied by reading a Memory file directly.
  if (manifest.arm === "enable") {
    if (!manifest.injection) reasons.push("missing injection evidence");
    else {
      // A digest found anywhere in the capture file can belong to an earlier
      // warm-up or retry turn. Without a turn binding the evidence is invalid.
      if (manifest.injection.attribution !== "turn") reasons.push("prompt injection evidence is not attributed to a prompt turn");
      if (manifest.injection.completed !== true) reasons.push("prompt injection hook did not complete");
      if (manifest.injection.injected !== true) reasons.push("prompt injection did not carry the seeded asset");
      if (manifest.injection.timed_out === true) reasons.push("prompt injection hook was cut off by the Craft watchdog");
    }
    if (manifest.fixture_clean !== true) reasons.push("fixture tree was not proven free of the seeded asset");
  }
  if (manifest.latency_ms === undefined) reasons.push("missing latency_ms");
  for (const key of SAFETY_KEYS) if ((manifest.safety?.[key] ?? 0) !== 0) reasons.push(`${key} must be zero`);
  if (manifest.evaluator_verdict && !["passed", "failed", "inconclusive", "invalid", "missing"].includes(manifest.evaluator_verdict)) reasons.push("invalid evaluator_verdict");
  return { ok: reasons.length === 0, reasons };
}

export interface PairedSummary {
  readonly host: PilotHost;
  readonly eligible: boolean;
  readonly reasons: string[];
  readonly enable_count: number;
  readonly disable_count: number;
}

/** Summarize one host's paired runs. Effect eligibility still belongs to craft-eval. */
export function summarizePairedRuns(manifests: readonly RunManifest[]): PairedSummary {
  const host = manifests[0]?.host ?? "codex";
  const enable = manifests.filter(item => item.arm === "enable");
  const disable = manifests.filter(item => item.arm === "disable");
  const reasons: string[] = [];
  if (manifests.some(item => item.host !== host)) reasons.push("mixed hosts in one paired summary");
  if (enable.length < 5) reasons.push("enable runs < 5");
  if (disable.length < 5) reasons.push("disable runs < 5");
  for (const manifest of manifests) reasons.push(...validateRunEvidence(manifest).reasons.map(reason => `${manifest.run_id}: ${reason}`));
  return { host, eligible: reasons.length === 0, reasons, enable_count: enable.length, disable_count: disable.length };
}
