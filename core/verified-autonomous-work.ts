import { createHash, randomUUID } from "node:crypto";
import { CraftStore, type JsonObject } from "./infrastructure/store.ts";
import { object, text } from "./validation.ts";
import { digestJson, payload } from "./digest.ts";
import { partialTraceCollections } from "./trace-child-selection.ts";

function list(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const values = value.map((item) => text(item, name));
  if (new Set(values).size !== values.length) throw new Error(`${name} must contain unique values`);
  return values;
}

const EFFECTS = new Set(["read_only", "local_write", "external_write", "destructive"]);

/** v0.12.12's single-agent vertical slice: action authorization is separate from model intent. */
export class VerifiedAutonomousWorkKernel {
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }

  prepare(args: JsonObject): JsonObject {
    const workId = String(args.work_id ?? `verified_work_${randomUUID().replaceAll("-", "")}`);
    const identity = { task_id: text(args.task_id, "task_id"), context_manifest_id: text(args.context_manifest_id, "context_manifest_id"), host: text(args.host, "host"), model: args.model === undefined ? null : text(args.model, "model"), effect: text(args.effect ?? "read_only", "effect"), workspace_digest: text(args.workspace_digest, "workspace_digest"), action_digest: text(args.action_digest, "action_digest"), acceptance_ref: text(args.acceptance_ref, "acceptance_ref"), budget: args.budget === undefined ? {} : object(args.budget, "budget") };
    if (!EFFECTS.has(identity.effect)) throw new Error("Unsupported verified work effect");
    const workDigest = digestJson(identity); const existing = this.store.find("verified_work", workId);
    if (existing) { if (existing.work_digest !== workDigest) throw new Error("Verified Work idempotency conflict"); return { work: existing, idempotent: true }; }
    return { work: this.store.create("verified_work", workId, { ...identity, work_digest: workDigest, status: "prepared", phase: "prepared", action_count: 0 }), idempotent: false };
  }

  authorize(args: JsonObject): JsonObject {
    const work = this.store.get("verified_work", text(args.work_id, "work_id"));
    if (!["prepared", "needs_replan", "paused"].includes(String(work.status))) throw new Error("Verified Work is not awaiting authorization");
    const effect = String(work.effect); if (effect !== "read_only" && args.approved !== true) throw new Error("Write effects require explicit approval");
    const authorization = text(args.authorization_ref ?? "local-read", "authorization_ref");
    if (effect !== "read_only" && args.platform_profile_id === undefined) throw new Error("Write effects require a verified platform profile");
    const saved = this.store.save("verified_work", String(work.id), { ...payload(work), status: "authorized", phase: "authorized", authorization_ref: authorization, platform_profile_id: args.platform_profile_id ?? null, approved_by: args.approved_by ?? null });
    return { work: saved, idempotent: false };
  }

  recordAction(args: JsonObject): JsonObject {
    const work = this.store.get("verified_work", text(args.work_id, "work_id"));
    if (work.status !== "authorized" && work.status !== "running") throw new Error("Verified Work is not authorized");
    const action = object(args.action_contract, "action_contract"); const key = text(args.idempotency_key, "idempotency_key");
    const receiptId = `verified_action_${work.id}_${key}`; const existing = this.store.find("verified_action_receipt", receiptId);
    if (existing) return { receipt: existing, work, idempotent: true };
    const receipt = this.store.create("verified_action_receipt", receiptId, { work_id: work.id, idempotency_key: key, action_contract: action, input_digest: text(args.input_digest, "input_digest"), result_digest: text(args.result_digest, "result_digest"), status: "observed", reobserved: args.reobserved === true, effect: work.effect });
    const saved = this.store.save("verified_work", String(work.id), { ...payload(work), status: "running", phase: "action_observed", action_count: Number(work.action_count ?? 0) + 1, last_receipt_id: receipt.id });
    return { receipt, work: saved, idempotent: false };
  }

  reobserve(args: JsonObject): JsonObject {
    const work = this.store.get("verified_work", text(args.work_id, "work_id")); const observed = text(args.observed_digest, "observed_digest");
    const expected = text(args.expected_digest ?? work.workspace_digest, "expected_digest"); const drifted = observed !== expected;
    const status = drifted ? "needs_replan" : "observed"; const saved = this.store.save("verified_work", String(work.id), { ...payload(work), status, phase: drifted ? "drift_detected" : "reobserved", observed_digest: observed, reobserve_count: Number(work.reobserve_count ?? 0) + 1 });
    return { work: saved, drifted, status };
  }

  deliver(args: JsonObject): JsonObject {
    const work = this.store.get("verified_work", text(args.work_id, "work_id")); if (work.status !== "observed") throw new Error("Delivery requires a re-observed work state");
    const verdict = text(args.acceptance_verdict, "acceptance_verdict"); const artifactIds = list(args.artifact_ids, "artifact_ids"); const evidenceIds = list(args.evidence_ids, "evidence_ids");
    if (verdict !== "passed") { const blocked = this.store.save("verified_work", String(work.id), { ...payload(work), status: "blocked", phase: "acceptance_failed", acceptance_verdict: verdict }); return { work: blocked, delivered: false }; }
    if (!artifactIds.length || !evidenceIds.length) throw new Error("Passed delivery requires artifacts and evidence");
    const delivery = this.store.create("verified_delivery", `verified_delivery_${work.id}`, { work_id: work.id, acceptance_verdict: verdict, artifact_ids: artifactIds, evidence_ids: evidenceIds, delivery_digest: digestJson({ work_id: work.id, verdict, artifactIds, evidenceIds }) });
    const saved = this.store.save("verified_work", String(work.id), { ...payload(work), status: "delivered", phase: "delivered", delivery_id: delivery.id, acceptance_verdict: verdict });
    return { work: saved, delivery, delivered: true };
  }

  resume(args: JsonObject): JsonObject {
    const work = this.store.get("verified_work", text(args.work_id, "work_id")); if (!["paused", "needs_replan", "interrupted"].includes(String(work.status))) throw new Error("Only paused or interrupted work can resume");
    const contextDigest = text(args.context_digest, "context_digest"); const observedDigest = text(args.observed_digest, "observed_digest");
    if (contextDigest !== text(args.expected_context_digest ?? contextDigest, "expected_context_digest")) throw new Error("Resume context changed; replan required");
    const saved = this.store.save("verified_work", String(work.id), { ...payload(work), status: "authorized", phase: "resumed", context_digest: contextDigest, observed_digest: observedDigest, resume_count: Number(work.resume_count ?? 0) + 1 });
    return { work: saved, resumed: true };
  }

  handoff(args: JsonObject): JsonObject {
    const work = this.store.get("verified_work", text(args.work_id, "work_id")); if (!["authorized", "running", "paused", "needs_replan"].includes(String(work.status))) throw new Error("Work is not handoffable");
    const targetHost = text(args.target_host, "target_host"); const handoffId = String(args.handoff_id ?? `verified_handoff_${randomUUID().replaceAll("-", "")}`); const identity = { work_id: work.id, target_host: targetHost, context_manifest_id: work.context_manifest_id, action_count: work.action_count, allowed_effect: work.effect, resume_digest: digestJson({ work_id: work.id, targetHost, action_count: work.action_count }) };
    const existing = this.store.find("verified_handoff", handoffId); if (existing) return { handoff: existing, idempotent: true };
    const handoff = this.store.create("verified_handoff", handoffId, { ...identity, status: "ready" });
    const saved = this.store.save("verified_work", String(work.id), { ...payload(work), status: "paused", phase: "handoff", handoff_id: handoff.id });
    return { handoff, work: saved, idempotent: false };
  }

  get(args: JsonObject): JsonObject { return { work: this.store.get("verified_work", text(args.work_id, "work_id")) }; }
}

/** Platform claims are admitted only after verifier-attributed conformance. */
export class SandboxConformanceKernel {
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }
  save(args: JsonObject): JsonObject {
    const id = String(args.profile_id ?? `sandbox_conformance_${text(args.platform, "platform")}`); const platform = text(args.platform, "platform"); const checks = object(args.checks, "checks");
    const record = { platform, isolation: text(args.isolation, "isolation"), network: text(args.network, "network"), checks, verifier: text(args.verifier, "verifier"), status: args.status === undefined ? "unverified" : text(args.status, "status"), capabilities: list(args.capabilities, "capabilities") };
    const existing = this.store.find("sandbox_conformance", id); return { profile: existing ? this.store.save("sandbox_conformance", id, { ...payload(existing), ...record }) : this.store.create("sandbox_conformance", id, record), idempotent: false };
  }
  admit(args: JsonObject): JsonObject {
    const effect = text(args.effect, "effect"); if (!EFFECTS.has(effect)) throw new Error("Unsupported effect"); if (effect === "read_only") return { allowed: true, reason: "portable_read_only", profile: null };
    const profile = this.store.get("sandbox_conformance", text(args.profile_id, "profile_id")); const allowed = profile.status === "verified" && profile.isolation === "verified" && profile.network === "deny" && (profile.capabilities as string[]).includes(effect);
    if (!allowed) throw new Error("Platform conformance does not admit this effect"); return { allowed: true, reason: "verified_platform_boundary", profile };
  }
  get(args: JsonObject): JsonObject { return { profile: this.store.get("sandbox_conformance", text(args.profile_id, "profile_id")) }; }
}

/** Content-free Trace Explorer projection for user-facing diagnostics. */
export class TraceExplorerKernel {
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }
  query(args: JsonObject = {}): JsonObject {
    const limit = args.limit === undefined ? 100 : Number(args.limit); if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error("limit must be between 1 and 10000");
    const partial = partialTraceCollections(this.store, ["trace", "trace_event"]);
    if (partial) {
      const traces = (partial.records.trace ?? []).filter(item => (args.task_id === undefined || item.task_id === args.task_id) && (args.status === undefined || item.status === args.status)).slice(0, limit);
      const events = partial.records.trace_event ?? [];
      let incompleteTraces = 0;
      const rows = traces.map(trace => {
        const selected = events.filter(event => event.trace_id === trace.id);
        if (Number.isSafeInteger(trace.event_count) && Number(trace.event_count) > selected.length) incompleteTraces++;
        return { trace, events: selected.map(event => ({ id: event.id, sequence: event.sequence, event_kind: event.event_kind, source: event.source, trust: event.trust, usage: event.usage ?? null, data_digest: digestJson(event.data ?? {}) })) };
      });
      const truncated = Object.values(partial.possibly_truncated).some(Boolean);
      return { traces: rows, count: rows.length, incomplete: partial.incomplete || truncated || incompleteTraces > 0,
        snapshot_scope: "owner_registry_snapshot_project_partitions_not_atomic",
        omitted_project_count: partial.omitted_project_count, omitted_project_count_may_include_aliases: partial.incomplete, omitted_projects: partial.omitted_projects, truncated,
        possibly_truncated: partial.possibly_truncated, incomplete_trace_count: incompleteTraces };
    }
    const traces = this.store.list("trace", limit, (item) => (args.task_id === undefined || item.task_id === args.task_id) && (args.status === undefined || item.status === args.status));
    const rows = traces.map((trace) => ({ trace, events: this.store.list("trace_event", 10_000, (event) => event.trace_id === trace.id).map((event) => ({ id: event.id, sequence: event.sequence, event_kind: event.event_kind, source: event.source, trust: event.trust, usage: event.usage ?? null, data_digest: digestJson(event.data ?? {}) })) }));
    const incompleteTraces = rows.filter(row => Number.isSafeInteger(row.trace.event_count) && Number(row.trace.event_count) > row.events.length).length;
    return { traces: rows, count: rows.length, incomplete: incompleteTraces > 0, incomplete_trace_count: incompleteTraces,
      omitted_project_count: 0, snapshot_scope: "uncoordinated_project_partitions" };
  }
}
