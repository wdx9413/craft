import assert from "node:assert/strict";
import test from "node:test";
import { scopeMatches } from "../core/self-evolution/governance.ts";
import type { GovernanceRecord, ScopeEnvelope } from "../core/self-evolution/types.ts";

function record(scope_envelope: ScopeEnvelope, extra: Record<string, unknown> = {}): GovernanceRecord {
  return {
    id: "r", asset_kind: "fact",
    asset_ref: { kind: "artifact", id: "a", version: 1, digest: "sha256:a" },
    content_digest: "sha256:a", scenario_key: "coding", domain: "knowledge",
    scope_envelope, status: "project_current", version: 1, source_refs: [], evidence_refs: [],
    evaluation_refs: [], promotion_refs: [], history: [], feedback: [], created_at: "", updated_at: "",
    ...extra,
  } as GovernanceRecord;
}

function scope(extra: Partial<ScopeEnvelope> = {}): ScopeEnvelope {
  return { visibility: "project", project_ids: ["project:alpha"], ...extra };
}

test("scopeMatches audience gate", () => {
  const r = record(scope({ audience: ["docs", "coding"] }));
  assert.equal(scopeMatches(r, scope({ audience: ["docs"] }), false, []), true);
  assert.equal(scopeMatches(r, scope({ audience: ["docs", "legal"] }), false, []), false);
});

test("scopeMatches purpose gate", () => {
  const r = record(scope({ purpose: ["coding", "architecture"] }));
  assert.equal(scopeMatches(r, scope({ purpose: ["coding"] }), false, []), true);
  assert.equal(scopeMatches(r, scope({ purpose: ["coding", "ops"] }), false, []), false);
});

test("scopeMatches retention gate", () => {
  const r = record(scope({ retention: ["90d"] }));
  assert.equal(scopeMatches(r, scope({ retention: ["90d"] }), false, []), true);
  assert.equal(scopeMatches(r, scope({ retention: ["1y"] }), false, []), false);
});

test("scopeMatches custody gate", () => {
  const r = record(scope({ custody: "team:docs" }));
  assert.equal(scopeMatches(r, scope({ custody: "team:docs" }), false, []), true);
  assert.equal(scopeMatches(r, scope({ custody: "team:legal" }), false, []), false);
});

test("scopeMatches tenant gate", () => {
  const r = record(scope({ tenant_id: "tenant-acme" }));
  assert.equal(scopeMatches(r, scope({ tenant_id: "tenant-acme" }), false, []), true);
  assert.equal(scopeMatches(r, scope({ tenant_id: "tenant-other" }), false, []), false);
});

test("scopeMatches empty target constraints accept any record", () => {
  const r = record(scope());
  assert.equal(scopeMatches(r, scope(), false, []), true);
});

test("scopeMatches global canary rule", () => {
  const r = record(scope({ visibility: "global" }), { status: "global_canary", canary_project_ids: ["project:alpha"] });
  assert.equal(scopeMatches(r, scope({ visibility: "global", project_ids: ["project:alpha"] }), true, ["project:alpha"]), true);
  assert.equal(scopeMatches(r, scope({ visibility: "global", project_ids: ["project:beta"] }), true, ["project:alpha"]), false);
});

test("scopeMatches rejects non-reusable statuses", () => {
  const r = record(scope(), { status: "diagnostic" });
  assert.equal(scopeMatches(r, scope(), false, []), false);
});
