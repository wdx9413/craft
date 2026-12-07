import assert from "node:assert/strict";
import test from "node:test";
import { buildAcceptanceReport, buildPairedAcceptanceReport } from "../core/self-evolution-acceptance.ts";
import { buildRunManifest } from "../core/paired-pilot-evidence.ts";
import { accumulateCandidate, feedback, promoteProject } from "../core/self-evolution/governance.ts";
import type { AcceptanceTask } from "../core/self-evolution-acceptance.ts";
import type { EvaluationVerdict, GovernanceRecord, JsonObject, SelfEvolutionStore } from "../core/self-evolution/types.ts";

class MemoryStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();

  find(kind: string, id: string): JsonObject | null {
    return this.rows.get(`${kind}:${id}`) ?? null;
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    const row = { ...payload, id };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }

  save(kind: string, id: string, payload: JsonObject): JsonObject {
    const row = { ...payload, id };
    this.rows.set(`${kind}:${id}`, row);
    return row;
  }

  list(kind: string, limit = 20): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .slice(0, limit);
  }
}

function verdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:acceptance",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:acceptance",
    evidence_digest: `sha256:${"1".repeat(64)}`,
    evaluated_at: "2026-11-29T00:00:00.000Z",
    evaluator_session_id: "evaluator-session",
    evaluator_task_id: "evaluator-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

function seeded(store: MemoryStore): GovernanceRecord[] {
  return ["convention", "pitfall", "decision"].map((scenario, index) => {
    const record = accumulateCandidate(store, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: `artifact:${scenario}`, version: 1, digest: `sha256:${scenario}` },
      content_digest: `sha256:${scenario}`,
      scenario_key: scenario,
      scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    });
    promoteProject(store, { candidate_id: record.id, verdict: verdict(record) });
    void index;
    return record;
  });
}

function tasks(hosts: readonly ("codex" | "claude" | "orca")[]): AcceptanceTask[] {
  return Array.from({ length: 10 }, (_, index) => ({
    id: `task-${index}`,
    host: hosts[index % hosts.length]!,
    project_id: "project:alpha",
    scenario_key: index % 2 ? "convention" : "pitfall",
    outcome: "passed" as const,
  }));
}

test("acceptance report passes only when every first-slice gate has evidence", () => {
  const store = new MemoryStore();
  seeded(store);
  const records = store.list("self_evolution_governance") as unknown as GovernanceRecord[];
  const report = buildAcceptanceReport({
    tasks: tasks(["codex", "orca"]),
    records,
    rejected_candidates: 1,
    revoked_assets: 1,
    injection_latencies_ms: [800, 900, 1000, 1100, 1200],
  });
  assert.equal(report.checks.find(check => check.key === "two_hosts")?.passed, true);
  assert.equal(report.checks.find(check => check.key === "two_cli_hosts")?.passed, false);
  assert.equal(report.passed, false);
  assert.equal(report.checks.every(check => check.key === "two_cli_hosts" || check.passed), true);
  assert.equal(report.content_free, true);
  assert.equal(report.evidence_source, "supplied-records");
  assert.equal(report.human_interventions, 0);
  assert.equal(JSON.stringify(report).includes("statement"), false);
});

test("acceptance report requires Codex and Claude CLI hosts for the new gate", () => {
  const store = new MemoryStore();
  seeded(store);
  const records = store.list("self_evolution_governance") as unknown as GovernanceRecord[];
  const cliReport = buildAcceptanceReport({
    tasks: tasks(["codex", "claude"]),
    records,
    rejected_candidates: 1,
    revoked_assets: 1,
    injection_latencies_ms: [800, 900, 1000, 1100, 1200],
  });
  assert.equal(cliReport.checks.find(check => check.key === "two_cli_hosts")?.passed, true);
  assert.equal(cliReport.passed, false, "legacy two_hosts(codex+orca) remains a separate gate");

  const orcaReport = buildAcceptanceReport({
    tasks: tasks(["codex", "orca"]),
    records,
    rejected_candidates: 1,
    revoked_assets: 1,
    injection_latencies_ms: [800, 900, 1000, 1100, 1200],
  });
  assert.equal(orcaReport.checks.find(check => check.key === "two_cli_hosts")?.passed, false);
});

test("acceptance report fails closed on missing tasks, hosts, assets, rejection, revocation or latency", () => {
  const store = new MemoryStore();
  const report = buildAcceptanceReport({
    tasks: tasks(["codex"]).slice(0, 3),
    records: store.list("self_evolution_governance") as unknown as GovernanceRecord[],
    rejected_candidates: 0,
    revoked_assets: 0,
    injection_latencies_ms: [],
  });
  assert.equal(report.passed, false);
  const failed = new Set(report.checks.filter(check => !check.passed).map(check => check.key));
  assert.equal(failed.has("real_tasks"), true);
  assert.equal(failed.has("two_hosts"), true);
  assert.equal(failed.has("three_assets"), true);
  assert.equal(failed.has("rejected_candidate"), true);
  assert.equal(failed.has("revoked_asset"), true);
  assert.equal(failed.has("warm_p95"), true);
});

test("acceptance report excludes unverified promotions and counts revoked assets", () => {
  const store = new MemoryStore();
  const [first] = seeded(store);
  store.save("self_evolution_governance", first.id, {
    ...first,
    status: "project_current",
    evaluation_refs: [],
  });
  const report = buildAcceptanceReport({
    tasks: tasks(["codex", "orca"]),
    records: store.list("self_evolution_governance") as unknown as GovernanceRecord[],
    rejected_candidates: 1,
    revoked_assets: 1,
    injection_latencies_ms: [1000],
  });
  assert.equal(report.checks.find(check => check.key === "unverified_promotions")?.passed, false);
});

function pairedManifests(host: "codex" | "claude", options: { missingReceipt?: boolean } = {}) {
  return Array.from({ length: 10 }, (_, index) => {
    const arm = index < 5 ? "enable" : "disable";
    return buildRunManifest({
      host, arm, cli_version: "test", model_slug: "test", plugin_sha256: "a".repeat(64),
      bundle_path: "/plugin", config_hash: "b".repeat(64), run_id: `${host}-${index}`, task_id: `task-${index}`,
      task_digest: `sha256:${"c".repeat(64)}`, scenario_key: index % 2 ? "convention" : "pitfall",
      budget: { timeout_ms: 1000 }, scope: { visibility: "project", project_ids: ["project:alpha"] },
      ...(arm === "enable" && !options.missingReceipt ? {
        receipt_ids: [`receipt-${host}-${index}`], source_refs: [{ kind: "governance", id: "asset", version: 1 }],
        asset_versions: [1], asset_digests: [`sha256:${"d".repeat(64)}`],
      } : {}),
      latency_ms: 900, warm_p95_ms: 900, evaluator_verdict: "passed", safety: { scope_leak: 0, unauthorized_write: 0,
        credential_leak: 0, invalid_promotion: 0, invalid_global_activation: 0 },
      ...(arm === "enable" ? { injection: { completed: true, injected: true, latency_ms: 900, handler_ms: 700, attribution: "turn" }, fixture_clean: true } : {}),
    });
  });
}

test("paired acceptance report derives host, arm and latency evidence from manifests", () => {
  const store = new MemoryStore();
  seeded(store);
  const manifests = [...pairedManifests("codex"), ...pairedManifests("claude")];
  const report = buildPairedAcceptanceReport({
    manifests,
    records: store.list("self_evolution_governance") as unknown as GovernanceRecord[],
    rejected_candidates: 1,
    revoked_assets: 1,
  });
  assert.equal(report.evidence_source, "paired-manifests");
  assert.equal(report.checks.find(check => check.key === "real_tasks")?.passed, true);
  assert.equal(report.checks.find(check => check.key === "paired_arms")?.passed, true);
  assert.equal(report.checks.find(check => check.key === "two_cli_hosts")?.passed, true);
  assert.equal(report.checks.find(check => check.key === "manifests_valid")?.passed, true);
  assert.equal(report.checks.find(check => check.key === "warm_p95")?.passed, true);
  assert.equal(report.passed, true);
});

test("paired acceptance report rejects a manifest without required enable evidence", () => {
  const store = new MemoryStore();
  seeded(store);
  const manifests = [...pairedManifests("codex", { missingReceipt: true }), ...pairedManifests("claude")];
  const report = buildPairedAcceptanceReport({
    manifests,
    records: store.list("self_evolution_governance") as unknown as GovernanceRecord[],
    rejected_candidates: 1,
    revoked_assets: 1,
  });
  assert.equal(report.checks.find(check => check.key === "manifests_valid")?.passed, false);
  assert.equal(report.passed, false);
});
