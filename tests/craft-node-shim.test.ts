import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/**
 * The Node probe in craft-node.sh decides whether a hook runs at all.
 *
 * The bundle imports `node:sqlite` statically, so an interpreter that has the
 * module but still needs `--experimental-sqlite` would pass the probe and then
 * crash the hook on its first import. These cases pin the accepted range.
 */
const shimPath = join(process.cwd(), "plugins", "craft-datasec", "hooks", "craft-node.sh");

function fakeNode(root: string, version: string): string {
  const path = join(root, "node");
  // The fake reports the version under test and forwards everything else to the
  // real interpreter, so the shim's own exec path still runs the bundle. The
  // interpreter path is converted to the form bash can exec.
  const real = spawnSync("cygpath", ["-u", process.execPath], { encoding: "utf8" }).stdout.trim()
    || process.execPath.replace(/\\/gu, "/");
  writeFileSync(
    path,
    `#!/usr/bin/env bash\nif [ "$1" = "-p" ] && [ "$2" = "process.versions.node" ]; then echo ${version}; exit 0; fi\nexec "${real}" "$@"\n`,
    "utf8",
  );
  chmodSync(path, 0o755);
  return path;
}

test("the probe accepts the Node versions that load node:sqlite without a flag", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-node-probe-"));
  try {
    const bundle = join(root, "bundle.cjs");
    writeFileSync(bundle, "process.exit(0);\n", "utf8");
    // 22.13 and 23.4 are the two releases where node:sqlite stopped
    // requiring --experimental-sqlite; 24+ keeps that promise.
    for (const version of ["22.13.0", "22.18.0", "23.4.0", "23.9.1", "24.21.0"]) {
      const node = fakeNode(root, version);
      const result = spawnSync("bash", [shimPath, bundle, "claude", "PreToolUse"], {
        cwd: root,
        input: "{}",
        encoding: "utf8",
        env: { ...process.env, CRAFT_NODE_BIN: node },
      });
      assert.equal(result.status, 0, `Node ${version} must be accepted: ${result.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the probe refuses the Node versions whose node:sqlite still needs a flag", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-node-probe-"));
  try {
    const bundle = join(root, "bundle.cjs");
    writeFileSync(bundle, "process.exit(0);\n", "utf8");
    for (const version of ["22.6.0", "22.12.0", "23.0.0", "23.3.0"]) {
      const node = fakeNode(root, version);
      const result = spawnSync("bash", [shimPath, bundle], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, CRAFT_NODE_BIN: node, CRAFT_NODE_PROBE_ONLY: "1" },
      });
      assert.equal(result.status, 1, `Node ${version} must be refused`);
      // The refusal must name the version it rejected and the requirement it
      // failed: "probe failed" alone leaves the operator guessing.
      assert.match(result.stderr, new RegExp(`Node ${version.replace(/\./gu, "\\.")}`), `the refusal must name the version: ${result.stderr}`);
      assert.match(result.stderr, /node:sqlite/u, `the refusal must name the requirement: ${result.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the memo path preserves the hook's exit code", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-node-exit-"));
  try {
    const bundle = join(root, "bundle.cjs");
    writeFileSync(bundle, "process.exit(3);\n", "utf8");
    const node = fakeNode(root, "24.21.0");
    const env = { ...process.env, CRAFT_NODE_BIN: node };
    // The first call discovers the interpreter and remembers it; the second
    // takes the memo path. Both must report the bundle's own exit code: a
    // swallowed code would let a failed redaction read as a success, because
    // the hook manifest sets onFailure: block.
    const first = spawnSync("bash", [shimPath, bundle, "claude", "PreToolUse"], {
      cwd: root, input: "{}", encoding: "utf8", env,
    });
    assert.equal(first.status, 3);
    const second = spawnSync("bash", [shimPath, bundle, "claude", "PreToolUse"], {
      cwd: root, input: "{}", encoding: "utf8", env,
    });
    assert.equal(second.status, 3, "the memo path must not swallow the exit code");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
