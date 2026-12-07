import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runPairedPilotDryRun } from "../scripts/e2e/paired-pilot-dry-run.ts";

test("paired pilot dry-run writes a content-free evidence tree", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-paired-dry-test-"));
  try {
    const out = join(root, "evidence");
    const result = runPairedPilotDryRun({ outDir: out, host: "codex", pairs: 5 });
    assert.equal(result.summary.eligible, true);
    assert.equal(result.summary.enable_count, 5);
    assert.equal(result.summary.disable_count, 5);
    for (const arm of ["enable", "disable"] as const) {
      for (let index = 0; index < 5; index += 1) {
        const dir = join(out, "codex", arm);
        assert(existsSync(join(dir, "manifest.json")));
      }
    }
    assert(existsSync(join(out, "run-summary.json")));
    assert(existsSync(join(out, "sha256sums.txt")));
    const manifest = JSON.parse(readFileSync(join(out, "codex", "enable", "manifest.json"), "utf8"));
    assert.equal(manifest.host_session_verified, false);
    assert.equal(manifest.content_free, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
