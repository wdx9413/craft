import type { GovernanceRecord } from "./self-evolution/types.ts";
import { buildGovernanceMetrics } from "./self-evolution-metrics.ts";
import { assertContentFree } from "./self-evolution/governance-projection.ts";

export interface AcceptanceTask {
  readonly id: string;
  readonly host: "codex" | "orca";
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
  readonly evidence_source: "supplied-records";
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

export function buildAcceptanceReport(input: AcceptanceInput): AcceptanceReport {
  const metrics = buildGovernanceMetrics(input.records);
  const hosts = new Set(input.tasks.map(task => task.host));
  const assets = reusableAssets(input.records);
  const distinctScenarios = new Set(assets.map(record => record.scenario_key));
  const injectionP95 = p95(input.injection_latencies_ms);
  const checks: AcceptanceCheck[] = [
    { key: "real_tasks", passed: input.tasks.length >= 10, actual: input.tasks.length, expected: 10 },
    { key: "two_hosts", passed: hosts.has("codex") && hosts.has("orca"), actual: [...hosts].join(","), expected: "codex,orca" },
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
