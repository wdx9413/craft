import assert from "node:assert/strict";
import test from "node:test";
import { buildRunManifest, summarizePairedRuns, validateRunEvidence, type RunEvidenceInput } from "../core/paired-pilot-evidence.ts";

function input(overrides: Partial<RunEvidenceInput> = {}): RunEvidenceInput {
  return {
    host: "codex", arm: "enable", cli_version: "0.172.0", model_slug: "gpt-test",
    plugin_sha256: "a".repeat(64), bundle_path: "/plugins/craft-context", config_hash: "b".repeat(64),
    run_id: "run-1", task_id: "task-1", task_digest: `sha256:${"c".repeat(64)}`, scenario_key: "coding",
    budget: { max_tokens: 1000 }, receipt_ids: ["receipt-1"], scope: { visibility: "project", project_ids: ["project:alpha"] },
    source_refs: [{ kind: "evidence", id: "e1" }], asset_versions: [1], asset_digests: [`sha256:${"d".repeat(64)}`],
    latency_ms: 900, safety: { scope_leak: 0, unauthorized_write: 0, credential_leak: 0, invalid_promotion: 0, invalid_global_activation: 0 },
    injection: { completed: true, injected: true, latency_ms: 900, handler_ms: 700, attribution: "turn" }, fixture_clean: true,
    evaluator_verdict: "passed", held_out: true, independent: true,
    evidence_ref: "report:1", evidence_digest: `sha256:${"e".repeat(64)}`,
    ...overrides,
  };
}

test("buildRunManifest is content-free and refuses caller-asserted host verification", () => {
  const manifest = buildRunManifest(input());
  assert.equal(manifest.schema, "craft.paired-pilot.run.v1");
  assert.equal(manifest.content_free, true);
  assert.equal(manifest.host_session_verified, false);
  assert.ok(manifest.manifest_digest.startsWith("sha256:"));
  assert.throws(() => buildRunManifest(input({ host_session_verified: true })), /host_session_verified/u);
});

test("validateRunEvidence fails closed on missing bindings or non-zero safety gates", () => {
  const valid = validateRunEvidence(buildRunManifest(input()));
  assert.equal(valid.ok, true);

  const missing = validateRunEvidence(buildRunManifest(input({ receipt_ids: undefined, asset_versions: undefined })));
  assert.equal(missing.ok, false);
  assert.match(missing.reasons.join(" "), /receipt_ids/u);

  const unsafe = validateRunEvidence(buildRunManifest(input({ safety: { scope_leak: 1 } })));
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.reasons.join(" "), /scope_leak/u);

  // The control arm has no plugin context, so it must not be rejected for lacking receipts/assets.
  const baseline = validateRunEvidence(buildRunManifest(input({
    arm: "disable", receipt_ids: undefined, asset_versions: undefined, asset_digests: undefined, source_refs: undefined,
  })));
  assert.equal(baseline.ok, true);
});

test("an enable run must prove prompt injection, not just completion", () => {
  // Reading a Memory file directly would otherwise look like a successful run.
  const notInjected = validateRunEvidence(buildRunManifest(input({ injection: { completed: true, injected: false, attribution: "turn" } })));
  assert.equal(notInjected.ok, false);
  assert.match(notInjected.reasons.join(" "), /did not carry the seeded asset/u);

  const killed = validateRunEvidence(buildRunManifest(input({ injection: { completed: false, injected: false, attribution: "turn" } })));
  assert.equal(killed.ok, false);
  assert.match(killed.reasons.join(" "), /did not complete/u);

  const absent = validateRunEvidence(buildRunManifest(input({ injection: undefined })));
  assert.equal(absent.ok, false);
  assert.match(absent.reasons.join(" "), /missing injection evidence/u);
});

test("injection evidence from another turn is not accepted", () => {
  // A warm-up prompt can leave the digest in the capture file; without a turn
  // binding the measured turn would look injected.
  const unattributed = validateRunEvidence(buildRunManifest(input({ injection: { completed: true, injected: true } })));
  assert.equal(unattributed.ok, false);
  assert.match(unattributed.reasons.join(" "), /not attributed to a prompt turn/u);

  const unknown = validateRunEvidence(buildRunManifest(input({ injection: { completed: true, injected: true, attribution: "unknown" } })));
  assert.equal(unknown.ok, false);
  assert.match(unknown.reasons.join(" "), /not attributed to a prompt turn/u);
});

test("a watchdog timeout is reported as a distinct failure", () => {
  const timedOut = validateRunEvidence(buildRunManifest(input({
    injection: { completed: false, injected: false, attribution: "turn", timed_out: true },
  })));
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.reasons.join(" "), /cut off by the Craft watchdog/u);
});

test("summarizePairedRuns requires five arms per host", () => {
  const manifests = Array.from({ length: 4 }, (_, index) => buildRunManifest(input({
    run_id: `enable-${index}`, arm: "enable",
  })));
  const summary = summarizePairedRuns(manifests);
  assert.equal(summary.eligible, false);
  assert.match(summary.reasons.join(" "), /enable runs < 5/u);
});

test("buildRunManifest accepts claude host and rejects unknown host", () => {
  assert.equal(buildRunManifest(input({ host: "claude" })).host, "claude");
  assert.throws(() => buildRunManifest(input({ host: "orca" as never })), /host must be/u);
});
