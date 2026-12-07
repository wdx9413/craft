import assert from "node:assert/strict";
import test from "node:test";
import { buildDreamingReport } from "../core/self-evolution/dreaming.ts";
import type { GovernanceRecord } from "../core/self-evolution/types.ts";

function record(id: string, overrides: Partial<GovernanceRecord> = {}): GovernanceRecord {
  return {
    id, asset_kind: "fact", asset_ref: { kind: "artifact", id: `a:${id}`, version: 1, digest: `sha256:${id}` },
    content_digest: `sha256:${id}`, scenario_key: "coding", domain: "knowledge",
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    status: "project_current", version: 1, source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [],
    history: [{ type: "sim.experience", rationale: "why", expected_effect: "effect", evaluation_context: { verifier: "craft-eval", scenario_key: "coding" } }],
    feedback: [], created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as GovernanceRecord;
}

test("dreaming report is advisory and finds missing SIM, stale, duplicate and negative feedback", () => {
  const duplicate = record("dup-a", { content_digest: "sha256:same" });
  const report = buildDreamingReport({
    records: [
      duplicate,
      record("dup-b", { content_digest: "sha256:same" }),
      record("no-sim", { history: [] }),
      record("no-md", { content_ref: undefined }),
      record("negative", { feedback: [{ status: "degraded", at: "2026-12-04T00:00:00.000Z" }] }),
      record("old", { updated_at: "2026-01-01T00:00:00.000Z" }),
    ],
    scope: { visibility: "project", project_ids: ["project:alpha"] },
    now: "2026-12-05T00:00:00.000Z",
    stale_after_days: 30,
  });
  assert.equal(report.advisory_only, true);
  assert.equal(report.content_free, true);
  assert.equal(report.counts.duplicate_digest, 2);
  assert.equal(report.counts.missing_sim, 1);
  assert.equal(report.counts.missing_markdown, 6);
  assert.equal(report.counts.negative_feedback, 1);
  assert.equal(report.counts.stale, 1);
  assert.equal(JSON.stringify(report).includes("why"), false);
});
