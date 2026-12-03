import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject } from "./infrastructure/store.ts";
import { CraftStore } from "./infrastructure/store.ts";
import { TRACE_SCHEMA, TRACE_SCHEMA_REVISION } from "./runtime-truth.ts";
import { LocalTraceArchiveStore, type TraceArchivePointer, type TraceArchiveStore } from "./trace-archive-store.ts";
import { text } from "./validation.ts";
import { canonicalJson, stableDigest, payload } from "./digest.ts";
import { partialTraceCollections } from "./trace-child-selection.ts";

/** Current write format. Legacy callers may still import this name. */
export const TRACE_SCHEMA_VERSION = TRACE_SCHEMA;
export const LEGACY_TRACE_SCHEMA_VERSION = "craft.trace.v1";
export type TraceStatus = "running" | "completed" | "failed" | "cancelled" | "blocked";
export type TraceTrust = "observed" | "verified" | "human" | "untrusted";

const TERMINAL = new Set<TraceStatus>(["completed", "failed", "cancelled", "blocked"]);
const TRUST = new Set<TraceTrust>(["observed", "verified", "human", "untrusted"]);
const SIGNALS = new Set(["accepted", "rejected", "corrected", "retried", "stopped", "handoff", "rated"]);

function findTraceById(store: CraftStore, traceId: string): JsonObject | null {
  // Trace IDs already identify their shard. Avoid CraftStore.find's project
  // scan here: an unrelated project in lifecycle review must not block Trace writes.
  const find = store.findTraceChild as unknown as (kind: string, id: string, ownerTraceId: string) => JsonObject | null;
  return find.call(store, "trace", traceId, traceId);
}

function findTraceChildById(store: CraftStore, kind: "trace_event" | "trace_feedback", id: string, traceId: string): JsonObject | null {
  return store.findTraceChild(kind, id, traceId);
}

function withFeedbackIdLock<T>(runtimeDir: string, feedbackId: string, operation: () => T): T {
  const directory = join(runtimeDir, "trace-feedback-locks");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Trace feedback lock directory is unsafe");
  const path = join(directory, `${stableDigest(feedbackId).slice(7, 9)}.db`);
  try {
    const file = lstatSync(path);
    if (file.isSymbolicLink() || !file.isFile()) throw new Error("Trace feedback lock file is unsafe");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout=0");
    try { database.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (error instanceof Error && /locked|busy/iu.test(error.message)) throw new Error("Trace feedback ID conflict or busy; retry", { cause: error });
      throw error;
    }
    try { const result = operation(); database.exec("COMMIT"); return result; }
    catch (error) { database.exec("ROLLBACK"); throw error; }
  } finally { database.close(); }
}

function optional(value: unknown): string | null { return value === undefined || value === null ? null : text(value, "reference"); }
function object(value: unknown, name: string, fallback: JsonObject = {}): JsonObject {
  if (value === undefined) return fallback;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as JsonObject;
}
function strings(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const items = value.map((item) => text(item, name));
  if (new Set(items).size !== items.length) throw new Error(`${name} must contain unique values`);
  return items;
}
function number(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw new Error(`${name} must be a non-negative finite number`);
  return result;
}
function safeData(value: unknown, name: string): JsonObject {
  const result = object(value, name);
  if (/["']?(?:api[_-]?key|authorization|cookie|password|secret|token)["']?\s*[:=]/iu.test(JSON.stringify(result))) throw new Error(`${name} must not contain sensitive assignments`);
  return result;
}

/**
 * The canonical, host-neutral event ledger used by every adapter. Raw prompt
 * and business content is never persisted here; callers provide references,
 * digests and bounded state facts instead.
 */
export class TraceKernel {
  readonly store: CraftStore;
  readonly archives: TraceArchiveStore;
  constructor(store: CraftStore, archives: TraceArchiveStore = new LocalTraceArchiveStore(store.paths.logsDir)) { this.store = store; this.archives = archives; }

  private archiveStore(traceId: string): TraceArchiveStore {
    const root = this.store.projectTraceArchiveRoot(traceId);
    return root ? new LocalTraceArchiveStore(root) : this.archives;
  }

  start(args: JsonObject): JsonObject {
    const traceId = text(args.trace_id ?? `trace_${randomUUID().replaceAll("-", "")}`, "trace_id");
    const taskId = text(args.task_id, "task_id");
    const identity: JsonObject = { task_id: taskId, launch_id: optional(args.launch_id), run_id: optional(args.run_id), trial_id: optional(args.trial_id), attempt_id: optional(args.attempt_id), operation_id: optional(args.operation_id), model_fingerprint: optional(args.model_fingerprint), environment_fingerprint: optional(args.environment_fingerprint), capability_fingerprint: optional(args.capability_fingerprint), policy_fingerprint: optional(args.policy_fingerprint) };
    if (args.host !== undefined) identity.host = text(args.host, "host");
    if (args.project_scope !== undefined) {
      const scope = object(args.project_scope, "project_scope");
      if (scope.kind !== "project") throw new Error("project_scope kind must be project");
      identity.project_scope = { kind: "project", id: text(scope.id, "project_scope.id") };
    }
    if (args.session_id !== undefined) identity.session_id = text(args.session_id, "session_id");
    if (args.turn_id !== undefined) identity.turn_id = text(args.turn_id, "turn_id");
    const identityDigest = stableDigest(identity), metadataDigest = stableDigest(safeData(args.metadata, "metadata"));
    const prior = findTraceById(this.store, traceId);
    if (prior && prior.identity_digest !== identityDigest) throw new Error("Trace idempotency conflict");
    if (args.project_scope_id !== undefined || args.project_root !== undefined) {
      this.store.bindProjectTrace(traceId, text(args.project_scope_id, "project_scope_id"), args.project_root === undefined ? undefined : text(args.project_root, "project_root"));
    }
    return this.store.traceTransaction(traceId, () => {
      const existing = findTraceById(this.store, traceId);
      if (existing) {
        if (existing.identity_digest !== identityDigest) throw new Error("Trace idempotency conflict");
        return { trace: existing, idempotent: true };
      }
      return { trace: this.store.create("trace", traceId, { schema: TRACE_SCHEMA_VERSION, schema_revision: TRACE_SCHEMA_REVISION, ...identity, ...(args.telemetry_only === true ? { telemetry_only: true } : {}), identity_digest: identityDigest, status: "running", next_sequence: 0, event_count: 0, started_at: new Date().toISOString(), metadata_digest: metadataDigest }), idempotent: false };
    });
  }

  append(args: JsonObject): JsonObject {
    const traceId = text(args.trace_id, "trace_id");
    return this.store.traceTransaction(traceId, () => {
      const trace = this.store.get("trace", traceId);
      if (TERMINAL.has(String(trace.status) as TraceStatus)) throw new Error("Cannot append to a terminal Trace");
      const eventKind = text(args.event_kind ?? args.event_type, "event_kind");
      const requestedEventId = args.event_id === undefined ? null : String(args.event_id);
      const existingRequested = requestedEventId === null ? null : findTraceChildById(this.store, "trace_event", requestedEventId, traceId);
      const sequence = existingRequested ? Number(existingRequested.sequence) : args.sequence === undefined ? Number(trace.next_sequence) + 1 : Number(args.sequence);
      if (!Number.isInteger(sequence) || (!existingRequested && sequence !== Number(trace.next_sequence) + 1)) throw new Error("Trace event sequence must be the next contiguous integer");
      const trust = String(args.trust ?? (args.source === "human" ? "human" : "untrusted")) as TraceTrust;
      if (!TRUST.has(trust)) throw new Error("Trace event trust is unsupported");
      const eventId = requestedEventId ?? `${traceId}:${sequence}`;
      const data = safeData(args.data, "data");
      const identity = { trace_id: traceId, sequence, event_kind: eventKind, actor: String(args.actor ?? "system"), source: String(args.source ?? "craft"), trust, span_id: optional(args.span_id) ?? `${traceId}:span:${sequence}`, parent_span_id: optional(args.parent_span_id), operation_id: optional(args.operation_id), action_contract: args.action_contract === undefined ? null : safeData(args.action_contract, "action_contract"), state_before: args.state_before === undefined ? null : safeData(args.state_before, "state_before"), state_after: args.state_after === undefined ? null : safeData(args.state_after, "state_after"), input_refs: strings(args.input_refs, "input_refs"), output_refs: strings(args.output_refs, "output_refs"), capability_revision: optional(args.capability_revision), policy_revision: optional(args.policy_revision), model_fingerprint: optional(args.model_fingerprint), environment_fingerprint: optional(args.environment_fingerprint), workspace_before: optional(args.workspace_before), workspace_after: optional(args.workspace_after), usage: args.usage === undefined ? null : safeData(args.usage, "usage"), cost_usd: number(args.cost_usd, "cost_usd"), duration_ms: number(args.duration_ms, "duration_ms"), error_class: optional(args.error_class), status: optional(args.status), summary: optional(args.summary), data_digest: stableDigest(data), content_stored: false };
      const eventDigest = stableDigest(identity);
      const existing = existingRequested ?? findTraceChildById(this.store, "trace_event", eventId, traceId);
      if (existing) {
        if (existing.event_digest !== eventDigest) throw new Error("Trace event idempotency conflict");
        return { event: existing, trace, idempotent: true };
      }
      const event = this.store.create("trace_event", eventId, { schema: TRACE_SCHEMA_VERSION, schema_revision: TRACE_SCHEMA_REVISION, ...identity, event_digest: eventDigest, trace_id: traceId });
      this.store.appendEvent(`trace:${traceId}`, eventKind, { event_id: event.id, trace_id: traceId, sequence, event_digest: eventDigest, trust, output_refs: identity.output_refs });
      const savedTrace = this.store.save("trace", traceId, { ...payload(trace), next_sequence: sequence, event_count: Number(trace.event_count) + 1, last_event_id: event.id, last_event_at: event.created_at });
      return { event, trace: savedTrace, idempotent: false };
    });
  }

  observe(args: JsonObject): JsonObject {
    return this.append({ ...args, event_kind: "state.observed", trust: args.trust ?? "observed", actor: args.actor ?? "observer", data: args.data ?? {}, state_before: args.state_before ?? {}, state_after: args.state_after ?? {} });
  }

  feedback(args: JsonObject): JsonObject {
    const traceId = text(args.trace_id, "trace_id");
    const signal = text(args.signal, "signal"); if (!SIGNALS.has(signal)) throw new Error("Trace feedback signal is unsupported");
    const summary = text(args.summary, "summary"); const feedbackId = String(args.feedback_id ?? `feedback_${traceId}_${stableDigest({ signal, summary }).slice(-16)}`);
    return withFeedbackIdLock(this.store.paths.runtimeDir, feedbackId, () => this.store.traceTransaction(traceId, () => {
      this.store.get("trace", traceId);
      const existing = findTraceChildById(this.store, "trace_feedback", feedbackId, traceId);
      if (existing) {
        if (existing.trace_id !== traceId || existing.signal !== signal || existing.summary !== summary
          || args.value !== undefined && stableDigest(safeData(args.value, "value")) !== stableDigest(existing.value)
          || args.actor !== undefined && String(args.actor) !== existing.actor
          || args.outcome !== undefined && optional(args.outcome) !== existing.outcome
          || args.evidence_ids !== undefined && stableDigest(strings(args.evidence_ids, "evidence_ids")) !== stableDigest(existing.evidence_ids)) {
          throw new Error("Trace feedback idempotency conflict");
        }
        return { feedback: existing, idempotent: true };
      }
      const record = this.store.create("trace_feedback", feedbackId, { trace_id: traceId, signal, actor: String(args.actor ?? "human"), summary, value: args.value === undefined ? null : safeData(args.value, "value"), evidence_ids: strings(args.evidence_ids, "evidence_ids"), outcome: optional(args.outcome), signal_digest: stableDigest({ signal, summary, value: args.value ?? null }) });
      const event = this.append({ trace_id: traceId, event_kind: `feedback.${signal}`, actor: record.actor, source: "feedback", trust: record.actor === "human" ? "human" : "untrusted", summary, data: {}, output_refs: [record.id] });
      return { feedback: record, event, idempotent: event.idempotent === true };
    }));
  }

  finalize(args: JsonObject): JsonObject {
    const traceId = text(args.trace_id, "trace_id");
    return this.store.traceTransaction(traceId, () => {
      const trace = this.store.get("trace", traceId); const status = text(args.status, "status") as TraceStatus;
      if (!TERMINAL.has(status)) throw new Error("Trace final status is unsupported");
      if (TERMINAL.has(String(trace.status) as TraceStatus)) return { trace, idempotent: true };
      const event = this.append({ trace_id: traceId, event_kind: "trace.finalized", actor: "craft", source: "craft", trust: "verified", summary: text(args.summary, "summary"), status, data: {}, evidence_ids: strings(args.evidence_ids, "evidence_ids") });
      const saved = this.store.save("trace", traceId, { ...payload(event.trace as JsonObject), status, finalized_at: new Date().toISOString(), verdict: optional(args.verdict), final_evidence_ids: strings(args.evidence_ids, "evidence_ids") });
      return { trace: saved, event, idempotent: false };
    });
  }

  get(args: JsonObject): JsonObject {
    const traceId = text(args.trace_id, "trace_id"); let trace = this.store.find("trace", traceId);
    if (trace) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const count = Number(trace.event_count);
        const journal = Number.isSafeInteger(count) && count >= 0 && count <= 10_000 ? this.store.events(`trace:${traceId}`, count + 1) : [];
        const ids = journal.map(item => (item.payload as JsonObject | undefined)?.event_id);
        const events = ids.length === count && ids.every(id => typeof id === "string") && new Set(ids).size === count
          ? ids.map(id => this.store.findTraceChild("trace_event", String(id), traceId)) : [];
        const exact = events.length === count && events.every((event, index) => event?.trace_id === traceId && Number(event.sequence) === index + 1);
        let current = this.store.find("trace", traceId);
        if (!current) throw new Error("Trace changed during lookup; retry");
        if (current.version !== trace.version) { trace = current; continue; }
        const resolvedEvents = exact ? events : this.store.listTraceChildren("trace_event", traceId)
          .sort((a, b) => Number(a.sequence) - Number(b.sequence));
        const feedback = this.store.listTraceChildren("trace_feedback", traceId)
          .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(b.id).localeCompare(String(a.id)));
        current = this.store.find("trace", traceId);
        if (!current) throw new Error("Trace changed during lookup; retry");
        if (current.version === trace.version) return { trace, events: resolvedEvents, feedback };
        trace = current;
      }
      throw new Error("Trace changed during lookup; retry");
    }
    const archive = this.store.find("trace_archive", traceId); if (!archive) throw new Error(`Unknown trace: ${traceId}`);
    const bundle = this.archiveStore(traceId).read(this.archivePointer(archive));
    return { trace: bundle.trace, events: bundle.events, feedback: bundle.feedback, ...(bundle.telemetry_events ? { telemetry_events: bundle.telemetry_events } : {}), archived: true, archive };
  }

  query(args: JsonObject = {}): JsonObject {
    const limit = args.limit === undefined ? 100 : Number(args.limit); if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error("limit must be an integer between 1 and 10000");
    const traceId = args.trace_id === undefined ? null : text(args.trace_id, "trace_id"); const taskId = args.task_id === undefined ? null : text(args.task_id, "task_id"); const eventKind = args.event_kind === undefined ? null : text(args.event_kind, "event_kind"); const operationId = args.operation_id === undefined ? null : text(args.operation_id, "operation_id");
    if (traceId !== null) {
      const trace = this.store.find("trace", traceId);
      const hot = taskId === null || trace?.task_id === taskId ? this.store.listTraceChildren("trace_event", traceId) : [];
      const archive = this.store.find("trace_archive", traceId);
      const archived: JsonObject[] = archive && (taskId === null || archive.task_id === taskId)
        ? this.archiveStore(traceId).read(this.archivePointer(archive)).events.map(event => ({ ...event, archived: true, archive_uri: archive.archive_uri })) : [];
      const events = [...hot, ...archived].filter(event => (eventKind === null || event.event_kind === eventKind) && (operationId === null || event.operation_id === operationId))
        .sort((a, b) => String(a.trace_id).localeCompare(String(b.trace_id)) || Number(a.sequence) - Number(b.sequence)).slice(0, limit);
      return { schema: TRACE_SCHEMA_VERSION, count: events.length, events };
    }
    const partial = partialTraceCollections(this.store, taskId === null ? ["trace_event", "trace_archive"] : ["trace", "trace_event", "trace_archive"]);
    if (partial) {
      const traces = new Map((partial.records.trace ?? []).map(trace => [String(trace.id), trace]));
      let traceLookupFailures = 0, archiveReadFailures = 0;
      const hot = (partial.records.trace_event ?? []).filter(event => {
        if ((eventKind !== null && event.event_kind !== eventKind) || (operationId !== null && event.operation_id !== operationId)) return false;
        if (taskId === null) return true;
        let trace = traces.get(String(event.trace_id));
        if (!trace) {
          try { trace = this.store.find("trace", String(event.trace_id)) ?? undefined; }
          catch { traceLookupFailures++; return false; }
        }
        return trace?.task_id === taskId;
      });
      const archived: JsonObject[] = [];
      for (const archive of partial.records.trace_archive ?? []) {
        if (taskId !== null && archive.task_id !== taskId) continue;
        try {
          const bundle = this.archiveStore(String(archive.trace_id)).read(this.archivePointer(archive));
          archived.push(...bundle.events.filter(event => (eventKind === null || event.event_kind === eventKind) && (operationId === null || event.operation_id === operationId))
            .map(event => ({ ...event, archived: true, archive_uri: archive.archive_uri })));
        } catch { archiveReadFailures++; }
      }
      const events = [...hot, ...archived].sort((a, b) => String(a.trace_id).localeCompare(String(b.trace_id)) || Number(a.sequence) - Number(b.sequence)).slice(0, limit);
      const truncated = Object.values(partial.possibly_truncated).some(Boolean);
      return { schema: TRACE_SCHEMA_VERSION, count: events.length, events, incomplete: partial.incomplete || truncated || traceLookupFailures > 0 || archiveReadFailures > 0,
        snapshot_scope: "owner_registry_snapshot_project_partitions_not_atomic",
        omitted_project_count: partial.omitted_project_count, omitted_project_count_may_include_aliases: partial.incomplete, omitted_projects: partial.omitted_projects, truncated,
        possibly_truncated: partial.possibly_truncated, trace_lookup_failures: traceLookupFailures, archive_read_failures: archiveReadFailures };
    }
    const hot = this.store.list("trace_event", Number.MAX_SAFE_INTEGER, (item) => (traceId === null || item.trace_id === traceId) && (eventKind === null || item.event_kind === eventKind) && (operationId === null || item.operation_id === operationId) && (taskId === null || this.store.find("trace", String(item.trace_id))?.task_id === taskId));
    const archived: JsonObject[] = this.store.list("trace_archive", Number.MAX_SAFE_INTEGER, (archive) => (traceId === null || archive.trace_id === traceId) && (taskId === null || archive.task_id === taskId)).flatMap((archive): JsonObject[] => {
      const bundle = this.archiveStore(String(archive.trace_id)).read(this.archivePointer(archive));
      return bundle.events.filter((event) => (eventKind === null || event.event_kind === eventKind) && (operationId === null || event.operation_id === operationId)).map((event) => ({ ...event, archived: true, archive_uri: archive.archive_uri }));
    });
    const events = [...hot, ...archived].sort((a, b) => String(a.trace_id).localeCompare(String(b.trace_id))
      || Number(a.sequence) - Number(b.sequence)).slice(0, limit);
    return { schema: TRACE_SCHEMA_VERSION, count: events.length, events, incomplete: false, omitted_project_count: 0,
      snapshot_scope: "uncoordinated_project_partitions" };
  }

  replayBundle(args: JsonObject): JsonObject {
    const result = this.get(args); const trace = result.trace as JsonObject; const required = ["model_fingerprint", "environment_fingerprint", "capability_fingerprint", "policy_fingerprint"]; const replayable = required.every((key) => typeof trace[key] === "string" && String(trace[key]).length > 0) && (result.events as JsonObject[]).every((event) => event.event_kind === "trace.finalized" || (event.data_digest && event.action_contract !== null));
    return { schema: TRACE_SCHEMA_VERSION, trace_id: trace.id, replayable, raw_content: false, trace, events: result.events, feedback: result.feedback, replay: { required_fingerprints: required, state_refs: (result.events as JsonObject[]).map((event) => ({ sequence: event.sequence, before: event.workspace_before, after: event.workspace_after })) } };
  }

  compileCase(args: JsonObject): JsonObject {
    const result = this.get({ trace_id: args.trace_id }); const trace = result.trace as JsonObject; if (!TERMINAL.has(String(trace.status) as TraceStatus)) throw new Error("Trace Case requires a terminal Trace");
    const partition = String(args.partition ?? "development"); if (!(new Set(["development", "held_out"]).has(partition))) throw new Error("Trace Case partition is unsupported");
    const approvedBy = args.approved_by === undefined ? null : text(args.approved_by, "approved_by"); if (partition === "held_out" && approvedBy === null) throw new Error("held_out Trace Case requires approved_by");
    const caseId = String(args.case_id ?? `trace_case_${trace.id}`); const eventIds = (result.events as JsonObject[]).map((event) => String(event.id)); const identity = { source_trace_id: trace.id, trace_version: trace.version, event_ids: eventIds, partition, acceptance_contract_ref: optional(args.acceptance_contract_ref), summary: text(args.summary, "summary") }; const caseDigest = stableDigest(identity); const existing = this.store.find("trace_case", caseId);
    if (existing) { if (existing.case_digest !== caseDigest) throw new Error("Trace Case idempotency conflict"); return { case: existing, idempotent: true }; }
    return { case: this.store.create("trace_case", caseId, { ...identity, case_digest: caseDigest, sanitized: true, raw_content_stored: false, contamination_flags: strings(args.contamination_flags, "contamination_flags"), approved_by: approvedBy, status: "candidate" }), idempotent: false };
  }

  retentionPlan(args: JsonObject): JsonObject {
    const policyId = text(args.policy_id ?? "default", "policy_id"); const maxDays = Number(args.max_days ?? 7); const maxEvents = Number(args.max_events ?? 100_000); if (!Number.isInteger(maxDays) || maxDays < 1) throw new Error("max_days must be a positive integer"); if (!Number.isInteger(maxEvents) || maxEvents < 1) throw new Error("max_events must be a positive integer");
    if (args.replace !== undefined && args.replace !== true && args.replace !== false) throw new Error("replace must be a boolean");
    const existing = this.store.find("trace_policy", policyId); const identity = { max_days: maxDays, max_events: maxEvents, pii_mode: String(args.pii_mode ?? "digest_only") }; if (existing) { if (existing.identity_digest === stableDigest(identity)) return { policy: existing, idempotent: true }; if (args.replace !== true) throw new Error("Trace policy idempotency conflict"); return { policy: this.store.save("trace_policy", policyId, { ...payload(existing), ...identity, identity_digest: stableDigest(identity), policy_revision: Number(existing.policy_revision ?? 1) + 1, updated_by: String(args.updated_by ?? "operator") }), idempotent: false }; }
    return { policy: this.store.create("trace_policy", policyId, { ...identity, identity_digest: stableDigest(identity), policy_revision: 1, archive_before_delete: true, automatic_after_archive: true, deletion_requires_review: false }), idempotent: false };
  }

  /** Claim bounded retention work briefly; archive I/O runs outside SQLite transactions. */
  maintain(args: JsonObject = {}): JsonObject {
    const now = args.now === undefined ? new Date().toISOString() : text(args.now, "now");
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) throw new Error("now must be an ISO timestamp");
    const limit = Number(args.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("maintenance limit must be an integer between 1 and 20");
    const dueAt = (previous: JsonObject | null): number => previous?.next_retry_at || previous?.next_run_at
      ? Date.parse(String(previous.next_retry_at ?? previous.next_run_at)) : Date.parse(String(previous?.last_success_at ?? "")) + 3_600_000;
    const previous = this.store.find("maintenance_component", "trace_retention");
    const nextDue = dueAt(previous);
    if (Number.isFinite(nextDue) && nextDue > nowMs) return { status: "not_due", maintenance: previous };
    const claim = this.store.transaction(() => {
      const previous = this.store.find("maintenance_component", "trace_retention");
      const due = dueAt(previous);
      if (Number.isFinite(due) && due > nowMs) return { status: "not_due" as const, maintenance: previous };
      const maintenance = this.store.save("maintenance_component", "trace_retention", { status: "running", claim_id: randomUUID(), last_attempt_at: now,
        last_success_at: previous?.last_success_at ?? null, next_retry_at: new Date(nowMs + 60_000).toISOString(),
        consecutive_failures: Number(previous?.consecutive_failures ?? 0), trigger: "operation" });
      return { status: "claimed" as const, previous, maintenance };
    });
    if (claim.status === "not_due") return claim;
    const settle = (status: string, state: JsonObject): JsonObject => this.store.transaction(() => {
      const current = this.store.find("maintenance_component", "trace_retention");
      if (current?.claim_id !== claim.maintenance.claim_id) return { status: "superseded", maintenance: current };
      return { status, maintenance: this.store.save("maintenance_component", "trace_retention", {
        ...state, claim_id: claim.maintenance.claim_id, trigger: "operation",
      }) };
    });
    try {
      const result = this.retentionSweep({ now, limit });
      if (result.incomplete === true) return { ...settle("partial", { status: "degraded", last_attempt_at: now,
        last_success_at: claim.previous?.last_success_at ?? null, next_retry_at: new Date(nowMs + 60_000).toISOString(),
        consecutive_failures: Number(claim.previous?.consecutive_failures ?? 0) + 1, error_code: "TRACE_PROJECTS_UNAVAILABLE",
        omitted_project_count: result.omitted_project_count, omitted_projects: result.omitted_projects, archived: result.archived }), result };
      const next = new Date(nowMs + (Number(result.archived) === limit ? 60_000 : 3_600_000)).toISOString();
      return { ...settle("completed", { status: "healthy", last_attempt_at: now,
        last_success_at: now, next_run_at: next, next_retry_at: null, consecutive_failures: 0, archived: result.archived }), result };
    } catch {
      return settle("failed", { status: "degraded", last_attempt_at: now,
        last_success_at: claim.previous?.last_success_at ?? null, next_retry_at: new Date(nowMs + 60_000).toISOString(),
        consecutive_failures: Number(claim.previous?.consecutive_failures ?? 0) + 1, error_code: "TRACE_ARCHIVE_FAILED" });
    }
  }

  /** Archive and remove only terminal traces older than the retention window. */
  retentionSweep(args: JsonObject = {}): JsonObject {
    const now = args.now === undefined ? new Date().toISOString() : String(args.now);
    if (Number.isNaN(Date.parse(now))) throw new Error("now must be an ISO timestamp");
    const policy = this.resolveRetentionPolicy(args); const maxDays = policy.maxDays; const limit = Number(args.limit ?? 100);
    if (!Number.isInteger(maxDays) || maxDays < 1) throw new Error("max_days must be a positive integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error("limit must be an integer between 1 and 10000");
    const cutoff = Date.parse(now) - maxDays * 86_400_000;
    const partialStore = this.store as typeof this.store & { listTraceRetentionCandidatesPartial?: (cutoff: string, limit: number) => {
      records: JsonObject[]; incomplete: boolean; omitted_project_count: number; omitted_projects: unknown[];
    } };
    const selection = partialStore.listTraceRetentionCandidatesPartial?.(new Date(cutoff).toISOString(), limit);
    const candidates = selection?.records ?? this.store.listTraceRetentionCandidates(new Date(cutoff).toISOString(), limit);
    const archives: string[] = []; let deleted = 0;
    for (const trace of candidates) {
      const traceId = String(trace.id);
      const legacy = this.store.database.prepare("SELECT 1 FROM records WHERE kind='trace' AND id=? LIMIT 1").get(traceId) !== undefined;
      const primaryRevision = () => ({
        data: Number(this.store.database.prepare("PRAGMA data_version").get()!.data_version),
        local: Number(this.store.database.prepare("SELECT total_changes() AS n").get()!.n),
      });
      const before = legacy ? primaryRevision() : null;
      const events = this.store.listTraceChildren("trace_event", traceId);
      const feedback = this.store.listTraceChildren("trace_feedback", traceId);
      const telemetry = this.store.listTraceChildren("telemetry_event", traceId);
      const shardChildren = (kind: "trace_event" | "trace_feedback" | "telemetry_event") => this.store.traceShards.children(kind, traceId);
      const legacyOnly = legacy && ["trace_event", "trace_feedback", "telemetry_event"].every(kind =>
        shardChildren(kind as "trace_event" | "trace_feedback" | "telemetry_event").length === 0);
      const existing = this.store.find("trace_archive", traceId);
      const archive = existing ? this.archivePointer(existing) : this.archiveStore(String(trace.id)).write({ trace_id: String(trace.id), trace_version: Number(trace.version), archived_at: now, trace, events, feedback, ...(telemetry.length ? { telemetry_events: telemetry } : {}) });
      // Verify durable bytes even when retrying a previously published archive pointer.
      const archived = this.archiveStore(String(trace.id)).read(archive);
      if (archived.trace_id !== trace.id || archived.trace_version !== trace.version) throw new Error("Trace archive does not match terminal record");
      const versions = (records: JsonObject[]): string => stableDigest(records.map(item => [item.id, item.version]).sort());
      if (versions(archived.events) !== versions(events) || versions(archived.feedback) !== versions(feedback)
        || versions(archived.telemetry_events ?? []) !== versions(telemetry)) throw new Error("Trace archive does not contain the current child records");
      const telemetryIds = (archived.telemetry_events ?? []).map(event => String(event.id));
      const unchanged = (kind: "trace_event" | "trace_feedback" | "telemetry_event", snapshot: JsonObject[]) => {
        const current = this.store.listTraceChildren(kind, traceId);
        return versions(current) === versions(snapshot);
      };
      const removed = this.store.traceTransaction(traceId, () => {
        const currentTrace = this.store.find("trace", traceId);
        if (!currentTrace || Number(currentTrace.version) !== Number(trace.version)) return false;
        if (legacyOnly && before) {
          const current = primaryRevision();
          if (current.data !== before.data || current.local !== before.local
            || ["trace_event", "trace_feedback", "telemetry_event"].some(kind => shardChildren(kind as "trace_event" | "trace_feedback" | "telemetry_event").length > 0)) return false;
        } else if (!unchanged("trace_event", events) || !unchanged("trace_feedback", feedback) || !unchanged("telemetry_event", telemetry)) return false;
        const currentArchive = this.store.find("trace_archive", traceId);
        if (!currentArchive) this.store.create("trace_archive", traceId, { trace_id: trace.id, trace_version: trace.version, task_id: trace.task_id, status: trace.status, archived_at: now, last_event_at: trace.last_event_at ?? trace.updated_at, event_count: events.length, feedback_count: feedback.length, archive_backend_id: archive.backend_id ?? "local", archive_storage: archive.storage, archive_locator: archive.locator, archive_uri: archive.uri, archive_format: archive.format, content_digest: archive.content_digest, bytes: archive.bytes });
        else if (currentArchive.content_digest !== archive.content_digest) throw new Error("Trace archive idempotency conflict");
        this.store.removeTraceRecords(traceId, events.map((event) => String(event.id)), feedback.map((item) => String(item.id)), telemetryIds);
        return true;
      });
      if (removed) { archives.push(archive.uri); deleted += 1; }
    }
    return { schema: TRACE_SCHEMA_VERSION, now, policy_id: policy.id, policy_revision: policy.revision, policy_source: policy.source, max_days: maxDays, cutoff: new Date(cutoff).toISOString(), scanned: candidates.length, archived: archives.length, deleted, archives,
      incomplete: selection?.incomplete ?? false, omitted_project_count: selection?.omitted_project_count ?? 0,
      omitted_project_count_may_include_aliases: selection?.incomplete ?? false, omitted_projects: selection?.omitted_projects ?? [] };
  }

  appendTrial(args: JsonObject): JsonObject {
    const trialId = text(args.trial_id, "trial_id"); const traceId = `trial:${trialId}`; if (!this.store.find("trace", traceId)) this.start({ trace_id: traceId, task_id: String(this.store.get("trial", trialId).task_id), trial_id: trialId, environment_fingerprint: args.environment_fingerprint });
    return this.append({ ...args, trace_id: traceId, event_kind: args.event_kind ?? args.event_type, actor: args.actor ?? "system", source: args.source ?? "trial", trust: args.trust ?? (args.source === "human_observed" ? "human" : "observed"), data: args.data ?? {}, input_refs: args.input_refs ?? [], output_refs: [...strings(args.artifact_ids, "artifact_ids"), ...strings(args.evidence_ids, "evidence_ids")] });
  }

  private archivePointer(record: JsonObject): TraceArchivePointer {
    return { ...(record.archive_backend_id === undefined ? {} : { backend_id: text(record.archive_backend_id, "archive_backend_id") }), storage: String(record.archive_storage) as TraceArchivePointer["storage"], format: String(record.archive_format) as TraceArchivePointer["format"], locator: text(record.archive_locator, "archive_locator"), uri: text(record.archive_uri, "archive_uri"), content_digest: text(record.content_digest, "archive content_digest"), bytes: Number(record.bytes) };
  }

  private resolveRetentionPolicy(args: JsonObject): { id: string; revision: number; maxDays: number; source: "override" | "stored" | "builtin" } {
    if (args.max_days !== undefined) return { id: "override", revision: 0, maxDays: Number(args.max_days), source: "override" };
    const id = text(args.policy_id ?? "default", "policy_id"); const stored = this.store.find("trace_policy", id);
    if (stored) return { id, revision: Number(stored.policy_revision ?? 1), maxDays: Number(stored.max_days), source: "stored" };
    if (id !== "default") throw new Error("Unknown Trace retention policy");
    return { id: "default", revision: 0, maxDays: 7, source: "builtin" };
  }
}
