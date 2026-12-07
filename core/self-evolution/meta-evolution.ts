import type { JsonObject } from "./types.ts";

export const META_EVOLUTION_OBJECTS = [
  "retrieval_weights",
  "staleness_thresholds",
  "consolidation_cadence",
  "scenario_selectors",
] as const;

export type MetaEvolutionObject = typeof META_EVOLUTION_OBJECTS[number];

export const META_EVOLUTION_FORBIDDEN = [
  "identity",
  "frozen_floor",
  "permission_model",
  "evaluator_contract",
  "global_activation_policy",
  "budget_floor",
  "tracing",
] as const;

export interface MetaEvolutionProposal {
  readonly object: string;
  readonly change: JsonObject;
  readonly scope_envelope: JsonObject;
  readonly paired_verdict: {
    readonly status: "eligible" | "rejected" | "inconclusive";
    readonly held_out: boolean;
    readonly baseline_digest: string;
    readonly candidate_digest: string;
    readonly evidence_ref: string;
    readonly evidence_digest: string;
  };
  readonly rollback_ref: string;
}

export interface MetaEvolutionDecision {
  readonly allowed: boolean;
  readonly object: string | null;
  readonly reasons: readonly string[];
  readonly rollback_ref: string | null;
  readonly content_free: true;
}

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function isDigest(value: string): boolean { return /^(?:sha256:)?[a-f0-9]{64}$/iu.test(value); }

/**
 * A pure gate for evolving memory mechanics. It never applies a change; it only
 * decides whether an external paired verdict is strong enough to submit one.
 * Frozen Floor, Core Policy, identity and evaluator contracts are never objects.
 */
export function evaluateMetaEvolutionProposal(input: MetaEvolutionProposal): MetaEvolutionDecision {
  const object = text(input.object);
  const reasons: string[] = [];
  if (!(META_EVOLUTION_OBJECTS as readonly string[]).includes(object)) {
    reasons.push((META_EVOLUTION_FORBIDDEN as readonly string[]).includes(object)
      ? `meta-evolution cannot modify ${object}`
      : "meta-evolution object is not allowlisted");
  }
  if (!input.change || typeof input.change !== "object" || Array.isArray(input.change) || Object.keys(input.change).length === 0) {
    reasons.push("meta-evolution change must be a non-empty object");
  }
  const verdict = input.paired_verdict;
  if (!verdict || verdict.status !== "eligible") reasons.push("paired verdict must be eligible");
  if (verdict?.held_out !== true) reasons.push("paired verdict must include held-out evidence");
  if (!isDigest(text(verdict?.baseline_digest))) reasons.push("baseline digest is required");
  if (!isDigest(text(verdict?.candidate_digest))) reasons.push("candidate digest is required");
  if (text(verdict?.baseline_digest) === text(verdict?.candidate_digest)) reasons.push("baseline and candidate must differ");
  if (!text(verdict?.evidence_ref) || !isDigest(text(verdict?.evidence_digest))) reasons.push("paired evidence ref and digest are required");
  const rollbackRef = text(input.rollback_ref);
  if (!rollbackRef) reasons.push("rollback_ref is required");
  return { allowed: reasons.length === 0, object: object || null, reasons, rollback_ref: rollbackRef || null, content_free: true };
}
