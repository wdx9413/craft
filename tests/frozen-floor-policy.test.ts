import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { resolveFrozenFloorForProject } from "../core/frozen-floor-policy.ts";

function tempPaths(): { root: string; paths: ReturnType<typeof craftPaths> } {
  const root = mkdtempSync(join(tmpdir(), "craft-frozen-floor-"));
  const paths = craftPaths(root);
  return { root, paths };
}

test("frozen floor defaults to runtime-owned root and is immutable", () => {
  const { root, paths } = tempPaths();
  try {
    const floor = resolveFrozenFloorForProject(paths, "project:alpha");
    assert.deepEqual([...floor.guardrails.write], [resolve(root)]);
    assert.equal(floor.tracing.enabled, true);
    assert.equal(Object.isFrozen(floor), true);
    assert.equal(Object.isFrozen(floor.guardrails.write), true);
    assert.throws(() => { (floor as unknown as { scope: string[] }).scope.push("other"); }, TypeError);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("frozen floor accepts operator-owned absolute roots", () => {
  const { root, paths } = tempPaths();
  try {
    writeFileSync(paths.settingsFile, JSON.stringify({ frozenFloor: { writeRoots: [root], readRoots: [root], tracing: true } }));
    const floor = resolveFrozenFloorForProject(paths, "alpha");
    assert.deepEqual([...floor.guardrails.write], [resolve(root)]);
    assert.deepEqual([...floor.scope], ["alpha"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("frozen floor rejects relative paths, bad tracing and malformed budget", () => {
  const { root, paths } = tempPaths();
  try {
    writeFileSync(paths.settingsFile, JSON.stringify({ frozenFloor: { writeRoots: ["relative/path"] } }));
    assert.throws(() => resolveFrozenFloorForProject(paths, "alpha"), /absolute/u);
    writeFileSync(paths.settingsFile, JSON.stringify({ frozenFloor: { tracing: false } }));
    assert.equal(resolveFrozenFloorForProject(paths, "alpha").tracing.enabled, false);
    writeFileSync(paths.settingsFile, JSON.stringify({ frozenFloor: { budget: { maxTokensPerTurn: -1 } } }));
    assert.throws(() => resolveFrozenFloorForProject(paths, "alpha"), /non-negative/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
