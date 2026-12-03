import assert from "node:assert/strict";
import test from "node:test";
import { assertContentFree, projectGovernanceRecord } from "../core/self-evolution/governance-projection.ts";

const record = {
  id: "r1",
  asset_kind: "procedure",
  status: "project_current",
  domain: "coding",
  scenario_key: "s1",
  content_digest: "sha256:a",
  version: 1,
  scope_envelope: { visibility: "project", project_ids: ["p1"] },
  evidence_refs: [],
  evaluation_refs: ["e1"],
  promotion_refs: ["p1"],
  feedback: [
    { status: "confirmed", at: "2026-01-02T00:00:00Z", actor: "human", reason: "human:checked" },
    { status: "seen", at: "2026-01-01T00:00:00Z", actor: "agent", reason: "" },
  ],
  history: [{ type: "evaluation", at: "2026-01-03T00:00:00Z" }],
} as const;

test("projection derives reuse, feedback, verification and intervention facts from one record", () => {
  const projection = projectGovernanceRecord(record as never);
  assert.equal(projection.reuse_count, 1);
  assert.equal(projection.human_interventions, 1);
  assert.equal(projection.last_feedback_at, "2026-01-02T00:00:00Z");
  assert.equal(projection.last_verified_at, "2026-01-03T00:00:00Z");
  assert.deepEqual(projection.reason_labels, ["status:project_current", "scenario:s1", "scope:project"]);
  assert.equal(projection.unverified_promotion, false);
});

test("projection treats missing feedback and history as empty", () => {
  const projection = projectGovernanceRecord({ ...record, feedback: [], history: [], evaluation_refs: [] } as never);
  assert.equal(projection.reuse_count, 0);
  assert.equal(projection.last_feedback_at, null);
  assert.equal(projection.last_verified_at, null);
  assert.equal(projection.unverified_promotion, true);
});

test("content-free assertion accepts only whitelisted projection keys", () => {
  assertContentFree({ id: "r1", scenario_key: "s1", content_digest: "sha256:a", content_free: true });
  assert.throws(() => assertContentFree({ id: "r1", body: "raw prompt body", content_free: true }), /content-free/u);
  assert.throws(() => assertContentFree({ id: "r1", text: "owner prose", content_free: true }), /content-free/u);
});
