import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSelfEvolutionReceipt,
  selectReusableRecords,
} from "../core/self-evolution/context.ts";
import type {
  AssetKind,
  GovernanceRecord,
  ScopeEnvelope,
  SelfEvolutionStatus,
} from "../core/self-evolution/types.ts";

const scope: ScopeEnvelope = { visibility: "project", project_ids: ["project:alpha"] };

function record(
  id: string,
  status: SelfEvolutionStatus,
  options: {
    scenario?: string;
    digest?: string;
    visibility?: ScopeEnvelope["visibility"];
    projects?: readonly string[];
    kind?: AssetKind;
    assetRef?: string;
  } = {},
): GovernanceRecord {
  return {
    id,
    asset_kind: options.kind ?? "procedure",
    asset_ref: { kind: "procedure", id: options.assetRef ?? `asset:${id}`, version: 1, digest: options.digest ?? `sha256:${id}` },
    content_digest: options.digest ?? `sha256:${id}`,
    scenario_key: options.scenario ?? "product.web",
    domain: "experience",
    scope_envelope: {
      visibility: options.visibility ?? "project",
      ...(options.projects === undefined && options.visibility === "global"
        ? {}
        : { project_ids: options.projects ?? ["project:alpha"] }),
    },
    status,
    version: 1,
    source_refs: [],
    evidence_refs: [],
    evaluation_refs: [],
    promotion_refs: [],
    history: [],
    feedback: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

test("receipt selects project-current and project-confirmed only by exact project and scenario", () => {
  const records = [
    record("a", "project_current"),
    record("b", "project_confirmed"),
    record("c", "candidate"),
    record("d", "diagnostic"),
    record("e", "degraded"),
    record("f", "revoked"),
    record("g", "project_current", { projects: ["project:beta"] }),
    record("h", "project_current", { scenario: "other" }),
  ];
  const result = buildSelfEvolutionReceipt(records, { scope, scenario_key: "product.web", include_global: false });
  assert.deepEqual(result.entries.map((entry) => entry.id), ["a", "b"]);
});

test("receipt deduplicates same content digest and respects limit", () => {
  const result = buildSelfEvolutionReceipt([
    record("a", "project_current", { digest: "same" }),
    record("b", "project_confirmed", { digest: "same" }),
    record("c", "project_current", { digest: "other" }),
  ], { scope, scenario_key: "product.web", include_global: false, limit: 2 });
  assert.deepEqual(result.entries.map((entry) => entry.id), ["a", "c"]);
});

test("global records are excluded by default and included only when allowed", () => {
  const records = [
    record("g", "global_current", { visibility: "global" }),
    record("c", "global_canary", { visibility: "global", projects: ["project:alpha"] }),
    record("x", "global_candidate", { visibility: "global" }),
  ];
  assert.equal(buildSelfEvolutionReceipt(records, { scope, scenario_key: "product.web", include_global: false }).entries.length, 0);
  assert.deepEqual(
    buildSelfEvolutionReceipt(records, { scope, scenario_key: "product.web", include_global: true }).entries.map((entry) => entry.id),
    ["g", "c"],
  );
});

test("global canary is visible only to its selected projects", () => {
  const records = [record("c", "global_canary", { visibility: "global", projects: ["project:beta"] })];
  assert.equal(buildSelfEvolutionReceipt(records, { scope, scenario_key: "product.web", include_global: true }).entries.length, 0);
  assert.equal(buildSelfEvolutionReceipt(records, {
    scope: { visibility: "project", project_ids: ["project:beta"] },
    scenario_key: "product.web",
    include_global: true,
  }).entries.length, 1);
});

test("receipt never includes prose fields", () => {
  const value = record("a", "project_current");
  const result = buildSelfEvolutionReceipt([{ ...value, statement: "click publish", asset_ref: { ...value.asset_ref } } as unknown as GovernanceRecord], {
    scope,
    scenario_key: "product.web",
    include_global: false,
  });
  assert.equal(JSON.stringify(result).includes("click publish"), false);
  assert.equal(JSON.stringify(result).includes("statement"), false);
});

test("selectReusableRecords returns the same bounded set as the receipt", () => {
  const records = [record("a", "project_current"), record("b", "candidate"), record("c", "project_confirmed")];
  const selected = selectReusableRecords(records, { scope, scenario_key: "product.web", include_global: false });
  assert.deepEqual(selected.map((entry) => entry.id), ["a", "c"]);
});

test("non-reusable statuses and missing project ids are ignored", () => {
  const records = [
    record("a", "candidate"),
    record("b", "diagnostic"),
    record("c", "degraded"),
    record("d", "revoked"),
    record("e", "project_current", { projects: [] }),
    record("f", "global_current", { visibility: "project" }),
  ];
  assert.deepEqual(selectReusableRecords(records, { scope, scenario_key: "product.web", include_global: true }), []);
});
