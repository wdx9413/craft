import assert from "node:assert/strict";
import test from "node:test";
import { verifyInsightArchiveSource } from "../core/insight-source-verification.ts";
import type { JsonObject } from "../core/infrastructure/store.ts";

const scope = `project:${"a".repeat(64)}`;
const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task", session_id: "session", turn_id: "turn", source_digest: "sha256:digest" };
const ready = { status: "ready", project_scope_id: scope, task_id: "task", session_id: "session", turn_id: "turn", source_ref: "sha256:digest", task_result: "private transcript" };
const reader = (value: JsonObject) => async () => value;

test("Host insight source is rechecked without exposing transcript", async () => {
  assert.equal(await verifyInsightArchiveSource(source, scope, {}, reader(ready)), "current");
  for (const field of ["project_scope_id", "task_id", "session_id", "turn_id", "source_ref"]) {
    assert.equal(await verifyInsightArchiveSource(source, scope, {}, reader({ ...ready, [field]: "different" })), "changed");
  }
  assert.equal(await verifyInsightArchiveSource(source, scope, {}, reader({ status: "ineligible", reason: "task_source_digest_mismatch" })), "changed");
  assert.equal(await verifyInsightArchiveSource(source, scope, {}, reader({ status: "ineligible", reason: "task_not_verified_or_partition_mismatch" })), "unavailable");
  assert.equal(await verifyInsightArchiveSource({ ...source, project_scope_id: "other" }, scope, {}, reader(ready)), "unknown");
  assert.equal(await verifyInsightArchiveSource(source, scope, {}, async () => { throw new Error("supervisor restarted"); }), "unknown");
});

test("multi-turn insight is unavailable when any contributing source changes", async () => {
  const prior = { kind: "verified_host_archive", project_scope_id: scope, task_id: "previous", session_id: "session", turn_id: "earlier", source_digest: "sha256:prior" };
  const multi = { ...source, related_sources: [prior] };
  const read = async (id: unknown) => id === "previous"
    ? { status: "ready", project_scope_id: scope, task_id: "previous", session_id: "session", turn_id: "earlier", source_ref: "sha256:prior" }
    : ready;
  assert.equal(await verifyInsightArchiveSource(multi, scope, {}, read), "current");
  assert.equal(await verifyInsightArchiveSource(multi, scope, {}, async id => id === "previous" ? { status: "ineligible", reason: "task_source_digest_mismatch" } : ready), "changed");
  assert.equal(await verifyInsightArchiveSource({ ...multi, related_sources: [{ ...prior, project_scope_id: "project:other" }] }, scope, {}, read), "unknown");
});
