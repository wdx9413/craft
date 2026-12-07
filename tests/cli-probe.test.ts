import assert from "node:assert/strict";
import test from "node:test";
import { cliProbeEvidence, probeClaudeCli, probeCodexCli } from "../scripts/e2e/cli-probe.ts";

test("CLI probes report availability and capabilities without fabricating evidence", () => {
  const codex = probeCodexCli();
  const claude = probeClaudeCli();
  assert(["codex", "claude"].includes(codex.host));
  assert.equal(typeof codex.available, "boolean");
  assert.equal(typeof claude.available, "boolean");
  const evidence = cliProbeEvidence([codex, claude]);
  assert.equal(evidence.schema, "craft.cli-probe.v1");
  assert.equal(evidence.content_free, true);
  assert.equal(claude.available ? claude.version !== null : claude.errors.length > 0, true);
  assert.equal(codex.available ? codex.version !== null : codex.errors.length > 0, true);
});
