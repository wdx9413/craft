import type { JsonObject, SelfEvolutionStore } from "./types.ts";

export const USE_LEDGER_KIND = "self_evolution_use_ledger";

export type UseStage = "delivered" | "opened" | "applied" | "outcome";
export type UseOutcome = "pass" | "fail" | "unknown";

export interface UseEvent {
  readonly id: string;
  readonly record_id: string;
  readonly receipt_id: string;
  readonly session_id: string;
  readonly task_id: string;
  readonly stage: UseStage;
  readonly outcome: UseOutcome;
  readonly evidence_ref?: string;
  readonly at: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function recordUse(store: SelfEvolutionStore, input: Omit<UseEvent, "id">): UseEvent {
  if (!text(input.record_id) || !text(input.receipt_id) || !text(input.session_id) || !text(input.task_id)) {
    throw new Error("record_id, receipt_id, session_id and task_id are required");
  }
  if (!["delivered", "opened", "applied", "outcome"].includes(input.stage)) throw new Error("unsupported use stage");
  if (!["pass", "fail", "unknown"].includes(input.outcome)) throw new Error("unsupported use outcome");
  const id = `${input.record_id}:${input.receipt_id}:${input.session_id}:${input.task_id}:${input.stage}:${input.outcome}`;
  const existing = store.find(USE_LEDGER_KIND, id, undefined, false);
  if (existing) return existing as unknown as UseEvent;
  const event: UseEvent = { ...input, id };
  store.create(USE_LEDGER_KIND, id, event as unknown as JsonObject);
  return event;
}

export function hasSuccessfulUse(store: SelfEvolutionStore, recordId: string): boolean {
  const rows = store.list(USE_LEDGER_KIND, 1000, (row) => row.record_id === recordId, false) as unknown as UseEvent[];
  const byIdentity = new Map<string, Set<UseStage>>();
  for (const row of rows) {
    const identity = `${row.session_id}:${row.task_id}`;
    const stages = byIdentity.get(identity) ?? new Set<UseStage>();
    stages.add(row.stage);
    byIdentity.set(identity, stages);
  }
  return [...byIdentity.values()].some(stages => stages.has("opened") && stages.has("applied") && stages.has("outcome"));
}

export interface EffectScoreDetail {
  readonly score: number;
  readonly confidence: number;
  readonly sample_count: number;
}

/** Outcome evidence is sparse at first, so ranking exposes sample confidence. */
export function effectScoreDetail(store: SelfEvolutionStore, recordId: string): EffectScoreDetail {
  const rows = store.list(USE_LEDGER_KIND, 1000, (row) => row.record_id === recordId, false) as unknown as UseEvent[];
  const outcomes = rows.filter(row => row.stage === "outcome");
  const score = outcomes.filter(row => row.outcome === "pass").length
    - outcomes.filter(row => row.outcome === "fail").length;
  const sampleCount = outcomes.filter(row => row.outcome === "pass" || row.outcome === "fail").length;
  return { score, confidence: Math.min(1, sampleCount / 5), sample_count: sampleCount };
}

export function effectScore(store: SelfEvolutionStore, recordId: string): number {
  return effectScoreDetail(store, recordId).score;
}
