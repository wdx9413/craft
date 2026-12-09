import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codebaseUsageReport } from "../core/application/use-cases/codebase-usage.ts";

/**
 * The standalone Codebase product exposes only its own usage bucket. These
 * tests use empty log roots so the contract is checked without host noise:
 * structure and validation, not the shared pipeline's token math (covered by
 * @craft/capability-usage).
 */
async function emptyEnv(): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "craft-codebase-usage-"));
  await mkdir(join(root, "projects"), { recursive: true });
  await mkdir(join(root, "sessions"), { recursive: true });
  return {
    env: { CLAUDE_CONFIG_DIR: root, CODEX_HOME: root },
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 20 }),
  };
}

test("codebaseUsageReport returns only the codebase bucket and coverage metadata", async () => {
  const { env, cleanup } = await emptyEnv();
  try {
    const report = await codebaseUsageReport({}, env);
    assert.deepEqual(Object.keys(report).sort(), [
      "chars_per_token", "coverage", "craft_codebase", "host",
      "schema", "tz_offset_minutes", "unavailable_metrics", "unavailable_sources",
    ].sort());
    assert.deepEqual(Object.keys(report.craft_codebase).sort(), ["daily", "hourly"]);
    for (const grain of ["daily", "hourly"] as const) {
      assert.deepEqual(Object.keys(report.craft_codebase[grain]).sort(), ["by_cost", "by_model"]);
    }
    assert.equal(report.host, "both");
  } finally { await cleanup(); }
});

test("codebaseUsageReport validates range and numeric arguments", async () => {
  const { env, cleanup } = await emptyEnv();
  try {
    await assert.rejects(codebaseUsageReport({ from: "not-a-date" }, env), /from must be an ISO timestamp/u);
    await assert.rejects(codebaseUsageReport({ host: "other" }, env), /host must be claude, codex or both/u);
    await assert.rejects(codebaseUsageReport({ tz_offset_minutes: 900 }, env), /tz_offset_minutes/u);
    await assert.rejects(codebaseUsageReport({ chars_per_token: 0 }, env), /chars_per_token/u);
  } finally { await cleanup(); }
});

test("codebaseUsageReport accepts a bounded ISO range and a single host", async () => {
  const { env, cleanup } = await emptyEnv();
  try {
    const report = await codebaseUsageReport({
      from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", host: "codex", tz_offset_minutes: -480,
    }, env);
    assert.equal(report.host, "codex");
    assert.equal(report.tz_offset_minutes, -480);
    assert.equal(report.craft_codebase.daily.by_model.length, 0);
  } finally { await cleanup(); }
});
