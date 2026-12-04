import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore as LocalCraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { TraceKernel } from "../core/trace-kernel.ts";
import { TraceReviewKernel } from "../core/trace-review.ts";
import { ReplayRunnerKernel } from "../core/replay-runner.ts";
import { WorkbenchExperienceKernel } from "../core/workbench-experience.ts";
import { TraceExplorerKernel } from "../core/verified-autonomous-work.ts";
import { recentTraceEvents } from "../core/trace-child-selection.ts";

test("single Trace reads ignore unavailable unrelated owners but fail on the affected owner", async t => {
  const root = await mkdtemp(join(tmpdir(), "craft-trace-single-owner-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    if (!("listTraceRecordsManyPartial" in store)) { t.skip("requires the updated local store package"); return; }
    const kernel = new TraceKernel(store);
    for (const name of ["active", "removed"]) {
      const project = join(root, name); await mkdir(project);
      store.create("scope_alias", name, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: name } });
      store.bindProjectTrace(`${name}-trace`, name, project);
      kernel.start({ trace_id: `${name}-trace`, task_id: `${name}-task` });
      kernel.append({ trace_id: `${name}-trace`, event_kind: "step", operation_id: "check", action_contract: { effect: "read_only" } });
      kernel.feedback({ trace_id: `${name}-trace`, signal: "accepted", summary: "Verified" });
      if (name === "active") kernel.feedback({ trace_id: `${name}-trace`, signal: "corrected", summary: "Verified correction" });
      kernel.finalize({ trace_id: `${name}-trace`, status: "completed", summary: "Finished" });
    }
    await rm(join(root, "removed"), { recursive: true });
    const result = kernel.get({ trace_id: "active-trace" });
    assert.deepEqual((result.events as JsonObject[]).map(event => event.event_kind), ["step", "feedback.accepted", "feedback.corrected", "trace.finalized"]);
    assert.equal((result.feedback as JsonObject[]).length, 2);
    const children = store.listTraceChildren.bind(store);
    store.listTraceChildren = ((kind, traceId) => kind === "trace_feedback"
      ? [{ id: "a", updated_at: "same" }, { id: "b", updated_at: "same" }] as JsonObject[]
      : children(kind, traceId)) as typeof store.listTraceChildren;
    try {
      assert.equal((kernel.get({ trace_id: "active-trace" }).feedback as JsonObject[]).length, 2);
      assert.equal(recentTraceEvents(store, "active-trace").length, 4);
    } finally { store.listTraceChildren = children; }
    const events = store.events.bind(store);
    store.events = () => [];
    assert.equal((kernel.get({ trace_id: "active-trace" }).events as JsonObject[]).length, 4);
    store.events = events;
    assert.equal(kernel.query({ trace_id: "active-trace", operation_id: "check" }).count, 1);
    assert.equal(kernel.query({ trace_id: "active-trace", task_id: "other" }).count, 0);
    const partial = kernel.query({ task_id: "active-task", event_kind: "step" });
    assert.equal(partial.incomplete, true);
    assert.equal(partial.snapshot_scope, "owner_registry_snapshot_project_partitions_not_atomic");
    assert.equal(partial.omitted_project_count, 1);
    assert.equal(partial.count, 1);
    assert.equal(kernel.query({ task_id: "active-task", operation_id: "missing-operation" }).count, 0);
    const explorer = new TraceExplorerKernel(store).query({ task_id: "active-task" });
    assert.equal(explorer.incomplete, true);
    assert.equal(explorer.snapshot_scope, "owner_registry_snapshot_project_partitions_not_atomic");
    assert.equal(explorer.omitted_project_count, 1);
    assert.equal(explorer.count, 1);
    assert.equal(((explorer.traces as JsonObject[])[0]!.events as JsonObject[]).length, 4);
    assert.equal(((new TraceReviewKernel(store).review({ trace_id: "active-trace" })).review as JsonObject).status, "passed");
    const workbench = new WorkbenchExperienceKernel(store);
    const projection = workbench.query({ task_id: "active-task" });
    assert.equal(projection.incomplete, true);
    assert.equal(projection.omitted_project_count, 1);
    assert.equal(projection.snapshot_scope, "owner_registry_snapshot_project_partitions_not_atomic");
    assert.equal((projection.traces as JsonObject[]).length, 1);
    assert.equal((projection.timeline as JsonObject[]).length, 4);
    const replay = new ReplayRunnerKernel(store);
    const prepared = replay.prepare({ trace_id: "active-trace", replay_id: "replay", approval_ref: "approved", workspace_digest: "workspace" });
    assert.equal(((prepared.replay as JsonObject).event_ids as string[]).length, 1);
    assert.equal(((await replay.execute({ replay_id: "replay" })).replay as JsonObject).status, "completed");
    const unsafe = replay.prepare({ trace_id: "active-trace", replay_id: "unsafe", approval_ref: "approved", workspace_digest: "workspace" });
    store.create("trace_event", "foreign-event", { trace_id: "foreign", sequence: 1, event_kind: "step", action_contract: {} });
    assert.equal(kernel.query({ trace_id: "foreign" }).count, 1);
    store.save("replay_run", "unsafe", { ...(unsafe.replay as JsonObject), event_ids: ["foreign-event"] });
    await assert.rejects(replay.execute({ replay_id: "unsafe" }), /Trace event is unavailable or changed/u);
    const plan = new WorkbenchExperienceKernel(store).replayPlan({ trace_id: "active-trace" });
    assert.equal((plan.steps as JsonObject[]).length, 1);
    assert.throws(() => kernel.get({ trace_id: "removed-trace" }), /unavailable|LIFECYCLE_BLOCKED/u);
    assert.throws(() => kernel.query({ trace_id: "removed-trace" }), /unavailable|LIFECYCLE_BLOCKED/u);
    assert.throws(() => replay.prepare({ trace_id: "removed-trace", approval_ref: "approved", workspace_digest: "workspace" }), /unavailable|LIFECYCLE_BLOCKED/u);
    const partialStore = store as typeof store & { listTraceRecordsManyPartial: (kinds: string[], limit: number) => unknown };
    const partialScan = partialStore.listTraceRecordsManyPartial.bind(partialStore);
    partialStore.listTraceRecordsManyPartial = (kinds, limit) => {
      const result = partialScan(kinds, limit);
      rmSync(join(root, "active"), { recursive: true });
      return result;
    };
    const changedDuringRead = workbench.query({ task_id: "active-task" });
    assert.equal(changedDuringRead.incomplete, true);
    assert.equal(changedDuringRead.trace_read_failures, 1);
    assert.deepEqual(changedDuringRead.timeline, []);
    partialStore.listTraceRecordsManyPartial = partialScan;
    await mkdir(join(root, "active"));
    const originalFind = store.find.bind(store);
    store.create("trace_event", "missing-owner-event", { trace_id: "missing-owner-trace", event_kind: "step" });
    store.find = ((kind, ...args) => {
      if (kind === "trace" && args[0] === "missing-owner-trace") throw new Error("owner lookup unavailable");
      return originalFind(kind, ...args);
    }) as typeof store.find;
    try {
      const lookupFailure = kernel.query({ task_id: "active-task" });
      assert.equal(lookupFailure.trace_lookup_failures, 1);
      assert.equal(lookupFailure.incomplete, true);
    } finally { store.find = originalFind; }
    const insert = store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
    store.database.exec("BEGIN");
    try {
      for (let index = 0; index < 1001; index++) {
        insert.run("trace_event", `noise-${index}`, 1, JSON.stringify({ trace_id: "noise", event_kind: "noise", sequence: index }), "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z");
        insert.run("trace", `noise-${index}`, 1, JSON.stringify({ task_id: "noise", status: "running" }), "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z");
      }
      store.database.exec("COMMIT");
    } catch (error) { store.database.exec("ROLLBACK"); throw error; }
    const filtered = kernel.query({ event_kind: "step" });
    assert.equal(filtered.count, 0);
    assert.equal(filtered.truncated, true);
    assert.equal(filtered.incomplete, true);
    const truncatedProjection = workbench.query({ task_id: "active-task" });
    assert.equal(truncatedProjection.truncated, true);
    assert.equal(truncatedProjection.incomplete, true);
    assert.deepEqual(truncatedProjection.traces, []);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("global Trace query reports a missing archive while an exact query fails", async t => {
  const root = await mkdtemp(join(tmpdir(), "craft-trace-missing-archive-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    if (!("listTraceRecordsManyPartial" in store)) { t.skip("requires the updated local store package"); return; }
    const kernel = new TraceKernel(store);
    kernel.start({ trace_id: "archived", task_id: "task" });
    kernel.append({ trace_id: "archived", event_kind: "step", operation_id: "check" });
    kernel.finalize({ trace_id: "archived", status: "completed", summary: "Finished" });
    const complete = kernel.query({ event_kind: "step" });
    assert.equal(complete.incomplete, false);
    assert.equal(complete.snapshot_scope, "owner_registry_snapshot_project_partitions_not_atomic");
    const completeWorkbench = new WorkbenchExperienceKernel(store).query({ task_id: "task" });
    assert.equal(completeWorkbench.incomplete, false);
    assert.equal(completeWorkbench.omitted_project_count, 0);
    assert.equal(completeWorkbench.snapshot_scope, "owner_registry_snapshot_project_partitions_not_atomic");
    Object.defineProperty(store, "listTraceRecordsManyPartial", { value: undefined, configurable: true });
    try {
      const legacyGlobal = kernel.query({ event_kind: "step" });
      assert.equal(legacyGlobal.snapshot_scope, "uncoordinated_project_partitions");
      assert.equal(legacyGlobal.count, 1);
    } finally { delete (store as unknown as { listTraceRecordsManyPartial?: unknown }).listTraceRecordsManyPartial; }
    assert.equal(kernel.retentionSweep({ now: "2100-01-01T00:00:00.000Z" }).archived, 1);
    const archive = store.get("trace_archive", "archived");
    assert.equal(kernel.query({ trace_id: "archived", task_id: "task", event_kind: "step", operation_id: "check" }).count, 1);
    assert.equal(kernel.query({ trace_id: "archived", task_id: "task", event_kind: "step", operation_id: "other" }).count, 0);
    assert.equal(kernel.query({ trace_id: "archived", task_id: "other" }).count, 0);
    assert.equal(kernel.query({ task_id: "other" }).count, 0);
    assert.equal(kernel.query({ task_id: "task", event_kind: "step" }).count, 1);
    assert.equal(kernel.query({ task_id: "task", event_kind: "step", operation_id: "other" }).count, 0);
    await rm(join(store.paths.logsDir, String(archive.archive_locator)));
    assert.throws(() => kernel.query({ trace_id: "archived" }));
    const partial = kernel.query({ event_kind: "step" });
    assert.equal(partial.count, 0);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.archive_read_failures, 1);
    const partialStore = store as typeof store & { listTraceRecordsManyPartial: (kinds: string[], limit: number) => unknown };
    const scan = partialStore.listTraceRecordsManyPartial;
    partialStore.listTraceRecordsManyPartial = (() => ({ records: { trace_event: [], trace_archive: undefined }, possibly_truncated: {},
      incomplete: false, omitted_project_count: 0, omitted_projects: [] })) as unknown as typeof partialStore.listTraceRecordsManyPartial;
    try { assert.equal(kernel.query({ task_id: "task" }).count, 0); }
    finally { partialStore.listTraceRecordsManyPartial = scan; }
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
