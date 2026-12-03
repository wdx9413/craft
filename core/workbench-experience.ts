import { createHash } from "node:crypto";
import { CraftStore, type JsonObject } from "./infrastructure/store.ts";
import { text } from "./validation.ts";
import { digestJson } from "./digest.ts";
import { partialTraceCollections, recentTraceEvents } from "./trace-child-selection.ts";



function limit(value: unknown): number { const n = value === undefined ? 100 : Number(value); if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error("limit must be an integer between 1 and 1000"); return n; }

/** Read-only Workbench projection: timeline, outcome, evidence, versions and the next safe action. */
export class WorkbenchExperienceKernel {
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }

  query(args: JsonObject = {}): JsonObject {
    const n = limit(args.limit); const projectId = args.project_id === undefined ? null : text(args.project_id, "project_id"); const taskId = args.task_id === undefined ? null : text(args.task_id, "task_id"); const sessionId = args.session_id === undefined ? null : text(args.session_id, "session_id");
    const sessions = this.store.list("work_session", 10_000, (item) => (projectId === null || item.project_id === projectId) && (taskId === null || item.task_id === taskId) && (sessionId === null || item.id === sessionId)).slice(0, n);
    const taskIds = new Set(sessions.map((item) => String(item.task_id))); if (taskId) taskIds.add(taskId);
    const launches = this.store.list("work_launch", 10_000, (item) => taskIds.has(String(item.task_id))).slice(0, n);
    const partial = partialTraceCollections(this.store, ["trace"]);
    const traces = partial ? (partial.records.trace ?? []).filter(item => taskIds.has(String(item.task_id))).slice(0, n)
      : this.store.list("trace", 10_000, (item) => taskIds.has(String(item.task_id))).slice(0, n);
    const outcomes = this.store.list("outcome", 10_000, (item) => { const trial = this.store.find("trial", String(item.trial_id)); return Boolean(trial && taskIds.has(String(trial.task_id))); }).slice(0, n);
    const artifacts = this.store.list("artifact", n, (item) => taskIds.has(String(item.task_id)));
    const pilots = this.store.list("assured_work_pilot", 10_000, (item) => taskIds.has(String(item.task_id))).slice(0, n);
    let traceReadFailures = 0, incompleteTraces = 0;
    const timeline = traces.flatMap((trace) => {
      let events: JsonObject[];
      try { events = recentTraceEvents(this.store, String(trace.id)); }
      catch (error) { if (!partial) throw error; traceReadFailures++; return []; }
      if (Number.isSafeInteger(trace.event_count) && Number(trace.event_count) > events.length) incompleteTraces++;
      return events.map(event => ({ trace_id: trace.id, sequence: event.sequence, event_kind: event.event_kind, status: event.status, created_at: event.created_at, output_refs: event.output_refs }));
    }).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).slice(0, n);
    const nextAction = pilots.some((item) => item.status === "needs_replan") || sessions.some((item) => item.status === "needs_replan") ? "review_context_drift" : sessions.some((item) => item.status === "running") ? "observe_execution" : launches.some((item) => item.status === "awaiting_approval") ? "approve_or_deny" : "start_or_prepare_work";
    const truncated = Boolean(partial?.possibly_truncated.trace);
    const projection = { filters: { project_id: projectId, task_id: taskId, session_id: sessionId }, sessions: sessions.map(this.ref), launches: launches.map(this.ref), traces: traces.map(this.ref), outcomes: outcomes.map(this.ref), artifacts: artifacts.map(this.ref), pilots: pilots.map(this.ref), timeline, next_action: nextAction,
      incomplete: Boolean(partial?.incomplete || truncated || traceReadFailures || incompleteTraces), omitted_project_count: partial?.omitted_project_count ?? 0,
      omitted_project_count_may_include_aliases: partial?.incomplete ?? false, omitted_projects: partial?.omitted_projects ?? [], truncated,
      trace_read_failures: traceReadFailures, incomplete_trace_count: incompleteTraces,
      snapshot_scope: partial ? "owner_registry_snapshot_project_partitions_not_atomic" : "uncoordinated_project_partitions" };
    return { ...projection, projection_digest: digestJson(projection), content_free: true };
  }

  get(args: JsonObject): JsonObject { return this.query({ ...args, session_id: text(args.session_id, "session_id") }); }

  replayPlan(args: JsonObject): JsonObject {
    const traceId = text(args.trace_id, "trace_id"); const trace = this.store.get("trace", traceId); const events = recentTraceEvents(this.store, traceId).sort((a, b) => Number(a.sequence) - Number(b.sequence));
    const steps = events.filter((event) => event.action_contract !== null).map((event) => ({ sequence: event.sequence, event_kind: event.event_kind, action_digest: digestJson(event.action_contract), input_refs: event.input_refs, output_refs: event.output_refs }));
    return { trace_id: traceId, trace_version: trace.version, replayable: steps.length > 0 && Boolean(trace.model_fingerprint && trace.environment_fingerprint), steps, requires_revalidation: true, executes: false, raw_content: false };
  }

  review(args: JsonObject): JsonObject { const result = this.query(args); return { ...result, review_digest: digestJson(result), recommendations: [result.next_action], evidence_required: true }; }

  private ref(item: JsonObject): JsonObject { return { id: item.id, version: item.version, status: item.status ?? null, digest: item.content_digest ?? item.identity_digest ?? item.summary_digest ?? null }; }
}
