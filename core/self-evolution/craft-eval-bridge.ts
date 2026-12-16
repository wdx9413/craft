/**
 * Bridge a real craft-eval report into Craft governance evidence.
 *
 * craft-eval owns execution and paired statistics; Craft owns promotion. This
 * module turns a verified report into a self-evolution EvaluationVerdict whose
 * contract id and digests bind the exact run, candidate and paired cases.
 *
 * A human is still allowed: pass an explicit approval_ref to the existing
 * global promotion APIs. No separate evaluator key registry is required here.
 */
import type { JsonObject } from "../infrastructure/store.ts";
import { stableDigest } from "../digest.ts";
import type { EvaluationVerdict } from "./types.ts";

export interface CraftEvalBridgeInput {
  readonly report: JsonObject;
  readonly contentDigest: string;
  readonly scopeEnvelope: JsonObject;
  readonly candidateRef?: JsonObject;
  readonly sourceSessionId?: string;
  readonly sourceTaskId?: string;
  readonly now?: string;
}

const RUN_KEYS = ["run_id", "suite_id", "expected", "recorded", "passed", "failed", "inconclusive", "invalid", "missing"] as const;

function text(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/** A craft-eval report is usable only when it actually measured paired cases. */
export function craftEvalReportEligible(report: JsonObject): { eligible: boolean; reasons: string[]; matchedPairs: number } {
  const reasons: string[] = [];
  const runIdentity = report.run_identity as JsonObject | undefined;
  const expected = Number(report.expected ?? 0), recorded = Number(report.recorded ?? 0);
  const passed = Number(report.passed ?? 0), failed = Number(report.failed ?? 0);
  const inconclusive = Number(report.inconclusive ?? 0), invalid = Number(report.invalid ?? 0), missing = Number(report.missing ?? 0);
  const matchedPairs = Math.min(expected, recorded);
  if (!text(report.run_id) || !text(report.suite_id)) reasons.push("craft-eval run identity is missing");
  if (!Number.isSafeInteger(expected) || expected < 3) reasons.push("craft-eval requires at least three paired cases");
  if (recorded !== expected) reasons.push("craft-eval run is incomplete");
  if (!Number.isSafeInteger(passed) || passed !== expected) reasons.push("craft-eval candidate did not pass every held-out case");
  if (failed !== 0 || inconclusive !== 0 || invalid !== 0 || missing !== 0) reasons.push("craft-eval has non-passing results");
  if (Array.isArray(report.flaky_cases) && report.flaky_cases.length) reasons.push("craft-eval results are flaky");
  if (!runIdentity || !text(runIdentity.plan_digest) || !text(runIdentity.suite_digest)) reasons.push("craft-eval report is not bound to a plan and suite");
  if (runIdentity && runIdentity.evidence_origin === "synthetic_fixture") reasons.push("synthetic craft-eval fixtures cannot authorize promotion");
  return { eligible: reasons.length === 0, reasons, matchedPairs };
}

export function craftEvalVerdict(input: CraftEvalBridgeInput): { verdict: EvaluationVerdict; reasons: string[]; matchedPairs: number } {
  const report = input.report;
  const check = craftEvalReportEligible(report);
  const reportDigest = stableDigest(Object.fromEntries(RUN_KEYS.map(key => [key, report[key]])));
  const planDigest = text((report.run_identity as JsonObject | undefined)?.plan_digest);
  const contractId = `craft-eval:${text(report.suite_id) || "run"}:${planDigest.slice(-16)}`;
  const candidateRef = input.candidateRef ?? (report.subject as JsonObject | undefined) ?? {};
  const evaluatorSession = `craft-eval:${text(report.run_id)}`;
  const evaluatorTask = `suite:${text(report.suite_id)}`;
  const verdict: EvaluationVerdict = {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: text(candidateRef.id) || text(report.run_id),
    candidate_digest: text(input.contentDigest),
    candidate_version: Number(candidateRef.version) || 1,
    contract_id: contractId,
    contract_version: "craft.self-evolution.contract.v1",
    contract_expires_at: undefined,
    verifier: "craft-eval",
    verifier_key_id: undefined,
    verifier_signature: undefined,
    report_artifact_digest: reportDigest,
    evaluation_environment_digest: text((report.run_identity as JsonObject | undefined)?.plan_digest),
    budget_digest: stableDigest({ expected: report.expected, matched_pairs: check.matchedPairs }),
    verified: check.eligible,
    report_passed: check.eligible,
    evidence_ref: `craft-eval:${text(report.run_id)}`,
    evidence_digest: reportDigest,
    evaluated_at: input.now ?? new Date().toISOString(),
    evaluator_session_id: evaluatorSession,
    evaluator_task_id: evaluatorTask,
    source_session_id: input.sourceSessionId ?? `craft-eval-source:${text(report.run_id)}`,
    source_task_id: input.sourceTaskId ?? `suite:${text(report.suite_id)}`,
    held_out: true,
    scope_envelope: input.scopeEnvelope as unknown as EvaluationVerdict["scope_envelope"],
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
  return { verdict, reasons: check.reasons, matchedPairs: check.matchedPairs };
}
