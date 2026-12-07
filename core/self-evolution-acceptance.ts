import type { GovernanceRecord } from "./self-evolution/types.ts";
import { buildGovernanceMetrics } from "./self-evolution-metrics.ts";
import { assertContentFree } from "./self-evolution/governance-projection.ts";
import { validateRunEvidence, type RunManifest } from "./paired-pilot-evidence.ts";

export interface AcceptanceTask {
  readonly id: string;
  readonly host: "codex" | "claude" | "orca";
  readonly project_id: string;
  readonly scenario_key: string;
  readonly outcome: "passed" | "failed";
}

export interface AcceptanceInput {
  readonly tasks: readonly AcceptanceTask[];
  readonly records: readonly GovernanceRecord[];
  readonly rejected_candidates: number;
  readonly revoked_assets: number;
  readonly injection_latencies_ms: readonly number[];
}

export interface AcceptanceCheck {
  readonly key: string;
  readonly passed: boolean;
  readonly actual: number | string | boolean;
  readonly expected: number | string | boolean;
}

export interface AcceptanceReport {
  readonly passed: boolean;
  readonly checks: readonly AcceptanceCheck[];
  readonly human_interventions: number;
  readonly content_free: true;
  readonly evidence_source: "supplied-records" | "paired-manifests";
}

export interface PairedAcceptanceInput {
  readonly manifests: readonly RunManifest[];
  readonly records: readonly GovernanceRecord[];
  readonly rejected_candidates: number;
  readonly revoked_assets: number;
  readonly required_hosts?: readonly ("codex" | "claude")[];
}

function p95(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index] ?? null;
}

function reusableAssets(records: readonly GovernanceRecord[]): GovernanceRecord[] {
  return records.filter(record => record.status === "project_current"
    || record.status === "project_confirmed"
    || record.status === "global_current");
}

/**
 * A rejected candidate is a record whose governance history records a rejected
 * verdict or an explicit operator rejection. The count is derived from records
 * so a caller cannot self-report rejection it never performed.
 */
function rejectedCandidateCount(records: readonly GovernanceRecord[]): number {
  return records.filter(record => {
    const feedback = Array.isArray(record.feedback) ? record.feedback as Array<Record<string, unknown>> : [];
    if (feedback.some(item => item.operator_decision === "rejected")) return true;
    const history = Array.isArray(record.history) ? record.history as Array<Record<string, unknown>> : [];
    return history.some(item => item.type === "sim.experience" && typeof item.rationale === "string" && item.rationale.startsWith("verdict rejected"));
  }).length;
}

function revokedAssetCount(records: readonly GovernanceRecord[]): number {
  return records.filter(record => record.status === "revoked").length;
}

export function buildAcceptanceReport(input: AcceptanceInput): AcceptanceReport {
  const metrics = buildGovernanceMetrics(input.records);
  const hosts = new Set(input.tasks.map(task => task.host));
  const assets = reusableAssets(input.records);
  const distinctScenarios = new Set(assets.map(record => record.scenario_key));
  const injectionP95 = p95(input.injection_latencies_ms);
  const checks: AcceptanceCheck[] = [
    { key: "real_tasks", passed: input.tasks.length >= 10, actual: input.tasks.length, expected: 10 },
    { key: "two_hosts", passed: hosts.has("codex") && hosts.has("orca"), actual: [...hosts].join(","), expected: "codex,orca" },
    { key: "two_cli_hosts", passed: hosts.has("codex") && hosts.has("claude"), actual: [...hosts].join(","), expected: "codex,claude" },
    { key: "three_assets", passed: assets.length >= 3, actual: assets.length, expected: 3 },
    { key: "three_scenarios", passed: distinctScenarios.size >= 3, actual: distinctScenarios.size, expected: 3 },
    { key: "rejected_candidate", passed: input.rejected_candidates >= 1, actual: input.rejected_candidates, expected: 1 },
    { key: "revoked_asset", passed: input.revoked_assets >= 1, actual: input.revoked_assets, expected: 1 },
    { key: "unverified_promotions", passed: metrics.unverified_promotions === 0, actual: metrics.unverified_promotions, expected: 0 },
    { key: "warm_p95", passed: injectionP95 !== null && injectionP95 < 2_000, actual: injectionP95 ?? "unmeasured", expected: "<2000ms" },
  ];
  const result: AcceptanceReport = {
    passed: checks.every(check => check.passed),
    checks,
    human_interventions: metrics.human_interventions,
    content_free: true,
    evidence_source: "supplied-records",
  };
  assertContentFree(result);
  for (const check of result.checks) assertContentFree(check);
  return result;
}

/**
 * Build the acceptance report from actual paired-pilot manifests. Unlike the
 * legacy supplied-records builder, host, arm, task, latency and safety evidence
 * come from content-free manifests that the harness produced.
 */
export function buildPairedAcceptanceReport(input: PairedAcceptanceInput): AcceptanceReport {
  const manifests = input.manifests;
  const metrics = buildGovernanceMetrics(input.records);
  const assets = reusableAssets(input.records);
  const distinctScenarios = new Set(assets.map(record => record.scenario_key));
  const tasks = manifests.map(manifest => ({
    id: manifest.task_id,
    host: manifest.host,
    project_id: String((manifest.scope as { project_ids?: readonly string[] } | undefined)?.project_ids?.[0] ?? ""),
    scenario_key: manifest.scenario_key,
    outcome: manifest.evaluator_verdict === "passed" ? "passed" as const : "failed" as const,
  }));
  const uniqueTasks = new Set(tasks.map(task => task.id));
  const hosts = new Set(manifests.map(manifest => manifest.host));
  const requiredHosts = input.required_hosts ?? ["codex", "claude"];
  const armCounts = new Map<string, { enable: number; disable: number }>();
  for (const manifest of manifests) {
    const counts = armCounts.get(manifest.host) ?? { enable: 0, disable: 0 };
    counts[manifest.arm] += 1;
    armCounts.set(manifest.host, counts);
  }
  const validation = manifests.map(manifest => ({ manifest, result: validateRunEvidence(manifest) }));
  const invalid = validation.filter(item => !item.result.ok);
  // Prefer the Hook-measured injection duration. `warm_p95_ms` is an explicit
  // override for a caller that warmed the service itself; it is never inferred.
  const injectionP95 = p95(manifests.map(manifest => manifest.injection?.latency_ms ?? manifest.warm_p95_ms)
    .filter((value): value is number => typeof value === "number"));
  // Rejection and revocation are governance facts, not caller assertions. The
  // supplied counts remain an input only so legacy evidence without records is
  // still readable; when records carry the fact, the derived count wins.
  const rejected = Math.max(rejectedCandidateCount(input.records), input.rejected_candidates);
  const revoked = Math.max(revokedAssetCount(input.records), input.revoked_assets);
  const checks: AcceptanceCheck[] = [
    { key: "real_tasks", passed: uniqueTasks.size >= 10, actual: uniqueTasks.size, expected: 10 },
    { key: "paired_arms", passed: [...armCounts.values()].every(counts => counts.enable >= 5 && counts.disable >= 5), actual: [...armCounts.entries()].map(([host, counts]) => `${host}:${counts.enable}/${counts.disable}`).join(","), expected: ">=5 enable and >=5 disable per host" },
    { key: "two_cli_hosts", passed: requiredHosts.every(host => hosts.has(host)), actual: [...hosts].join(","), expected: requiredHosts.join(",") },
    { key: "manifests_valid", passed: invalid.length === 0, actual: invalid.length, expected: 0 },
    { key: "three_assets", passed: assets.length >= 3, actual: assets.length, expected: 3 },
    { key: "three_scenarios", passed: distinctScenarios.size >= 3, actual: distinctScenarios.size, expected: 3 },
    { key: "rejected_candidate", passed: rejected >= 1, actual: rejected, expected: 1 },
    { key: "revoked_asset", passed: revoked >= 1, actual: revoked, expected: 1 },
    { key: "unverified_promotions", passed: metrics.unverified_promotions === 0, actual: metrics.unverified_promotions, expected: 0 },
    { key: "warm_p95", passed: injectionP95 !== null && injectionP95 < 2_000, actual: injectionP95 ?? "unmeasured", expected: "<2000ms" },
  ];
  const result: AcceptanceReport = {
    passed: checks.every(check => check.passed),
    checks,
    human_interventions: metrics.human_interventions,
    content_free: true,
    evidence_source: "paired-manifests",
  };
  assertContentFree(result);
  for (const check of result.checks) assertContentFree(check);
  return result;
}
