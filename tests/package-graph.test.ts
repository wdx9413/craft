import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzePackageGraph, compareBaseline, detectStorageInternals, extractImports, packageNameOf,
  type CraftManifest, type FileFact, type GraphModel, type ImportFact,
} from "../scripts/ci/package-graph.ts";

/**
 * Each rule is fed a small graph that violates exactly it, plus a control that
 * does not. A rule that cannot fire is decoration: this is the same standard
 * `check-consistency-falsifiable.ts` applies to the consistency checker, and the
 * reason the analysis is a pure function over a `GraphModel`.
 */

const manifest = (name: string, dependencies: Record<string, string> = {}, extra: Partial<CraftManifest> = {}): CraftManifest => ({
  dir: name, repo: name.startsWith("@craft/") ? "craft-capability" : "craft-common", name, version: "1.0.0",
  dependencies, devDependencies: {}, peerDependencies: {}, optionalDependencies: {}, ...extra,
});

const imp = (owner: string, target: string, file = `${owner}/src/a.ts`, runtime = true, test = false): ImportFact =>
  ({ file, owner, target, runtime, test });

const file = (owner: string, path: string, ioLeaks: string[] = [], test = false): FileFact => ({ file: path, owner, test, ioLeaks });

const model = (manifests: CraftManifest[], imports: ImportFact[], files: FileFact[] = []): GraphModel => ({ manifests, imports, files });

const kinds = (findings: ReturnType<typeof analyzePackageGraph>): string[] => findings.map((item) => item.kind);

test("R1: a contracts package pointing at a store adapter is reported, type-only or not", () => {
  const graph = model(
    [manifest("craft-common-base", { "craft-common-store-local": "1.0.0" }), manifest("craft-common-store-local")],
    [imp("craft-common-base", "craft-common-store-local", "craft-common/craft-common-base/src/digest.ts", false)],
  );
  const findings = analyzePackageGraph(graph);
  assert.deepEqual(kinds(findings), ["common-imports-store-adapter"]);
  assert.match(findings[0]!.detail, /type-only/u, "the detail must say the edge is type-only, because that changes the fix");
});

test("R1 control: a test file reaching the adapter is not a shipped-contract violation", () => {
  const graph = model(
    [manifest("craft-common-log", { "craft-common-store-local": "1.0.0" }), manifest("craft-common-store-local")],
    [imp("craft-common-log", "craft-common-store-local", "craft-common/craft-common-log/tests/sink.test.ts", true, true)],
  );
  assert.deepEqual(analyzePackageGraph(graph), []);
});

test("R1: a second adapter under the same prefix is covered, so the rule is not hardcoded to -local", () => {
  const graph = model(
    [manifest("craft-common-base", { "craft-common-store-tencent-kb": "1.0.0" }), manifest("craft-common-store-tencent-kb")],
    [imp("craft-common-base", "craft-common-store-tencent-kb", "craft-common/craft-common-base/src/x.ts", false)],
  );
  assert.deepEqual(kinds(analyzePackageGraph(graph)), ["common-imports-store-adapter"]);
});

test("R2: infrastructure depending on a capability is reported", () => {
  // Declared, so R2 is the only rule in play; an undeclared version of the same
  // edge would also trip R4, which the next test covers.
  const graph = model(
    [manifest("craft-common-log", { "@craft/capability-knowledge": "1.0.0" }), manifest("@craft/capability-knowledge")],
    [imp("craft-common-log", "@craft/capability-knowledge")],
  );
  assert.deepEqual(kinds(analyzePackageGraph(graph)), ["common-imports-capability"]);
});

test("R3: a declared dependency nobody imports is a phantom", () => {
  const graph = model(
    [manifest("@craft/capability-context", { "@craft/capability-memory": "1.0.0" }), manifest("@craft/capability-memory")],
    [],
  );
  const findings = analyzePackageGraph(graph);
  assert.deepEqual(kinds(findings), ["phantom-dependency"]);
  assert.equal(findings[0]!.key, "phantom-dependency|@craft/capability-context|@craft/capability-memory");
});

test("R3 control: a devDependency-only declaration is not a phantom, and neither is an imported one", () => {
  const graph = model(
    [manifest("a", {}, { devDependencies: { b: "1.0.0" } }), manifest("b")],
    [],
  );
  assert.deepEqual(analyzePackageGraph(graph), []);
});

test("R4: an import with no declaration is implicit, except a package's own name", () => {
  const graph = model(
    [manifest("craft-common-store-local"), manifest("@craft/craft-notes"), manifest("@craft/capability-knowledge")],
    [
      imp("craft-common-store-local", "@craft/craft-notes", "craft-common/craft-common-store-local/tests/x.test.ts", true, true),
      imp("@craft/capability-knowledge", "@craft/capability-knowledge", "craft-capability/craft-knowledge/knowledge-auto-review.ts"),
    ],
  );
  const findings = analyzePackageGraph(graph);
  assert.deepEqual(kinds(findings), ["implicit-dependency"]);
  assert.equal(findings[0]!.target, "@craft/craft-notes", "self-reference through the exports map is legal and must not be reported");
});

test("R5: a capability importing the adapter from production code is reported; from a test it is not", () => {
  const graph = model(
    [manifest("@craft/capability-memory", { "craft-common-store-local": "1.0.0" }), manifest("craft-common-store-local")],
    [
      imp("@craft/capability-memory", "craft-common-store-local", "craft-capability/craft-memory/contribution.ts", false),
      imp("@craft/capability-memory", "craft-common-store-local", "craft-capability/craft-memory/tests/a.test.ts", true, true),
    ],
  );
  const findings = analyzePackageGraph(graph);
  assert.deepEqual(kinds(findings), ["capability-reaches-store-adapter"]);
  assert.equal(findings[0]!.count, 1, "only the production file counts");
});

test("R6: three independent storage-internal signals are detected", () => {
  assert.deepEqual(detectStorageInternals(`import { DatabaseSync } from "node:sqlite";`), ["imports node:sqlite"]);
  assert.deepEqual(detectStorageInternals(`const store = await new CraftStore(paths).open();`), ["constructs CraftStore"]);
  assert.deepEqual(detectStorageInternals(`store.database.prepare("SELECT 1")`), ["reads .database"]);
  assert.deepEqual(detectStorageInternals(`export const fine = 1;`), []);
  // `database` as a field name is not the CraftStore handle; the rule keys on the
  // member access so an unrelated `database?` declaration does not trip it.
  assert.deepEqual(detectStorageInternals(`private database: DatabaseSync | undefined;`), []);
});

test("R6: an io leak inside a test file is not reported", () => {
  const graph = model(
    [manifest("@craft/capability-memory")],
    [],
    [file("@craft/capability-memory", "craft-capability/craft-memory/tests/a.test.ts", ["reads .database"], true)],
  );
  assert.deepEqual(analyzePackageGraph(graph), []);
});

test("R6: production io leaks are reported per file and counted", () => {
  const graph = model(
    [manifest("@craft/capability-memory")],
    [],
    [
      file("@craft/capability-memory", "craft-capability/craft-memory/memory-capture.ts", ["reads .database"]),
      file("@craft/capability-memory", "craft-capability/craft-memory/memory-governance.ts", ["reads .database"]),
    ],
  );
  const findings = analyzePackageGraph(graph);
  assert.equal(findings.length, 2);
  assert.ok(findings.every((item) => item.kind === "capability-io-leak"));
});

test("extractImports distinguishes erased edges from runtime edges", () => {
  const source = [
    `import type { JsonObject } from "craft-common-store-local/store";`,
    `import { CraftStore } from "craft-common-store-local/store";`,
    `import { type A, type B } from "pkg";`,
    `import "side-effect";`,
    `export type { C } from "pkg";`,
    `export { D } from "pkg";`,
    `const lazy = await import("craft-common-store-local/store");`,
    `const legacy = require("pkg");`,
  ].join("\n");
  const imports = extractImports("x.ts", source);
  assert.deepEqual(imports.map((item) => [item.specifier, item.runtime]), [
    ["craft-common-store-local/store", false],
    ["craft-common-store-local/store", true],
    ["pkg", false],
    ["side-effect", true],
    ["pkg", false],
    ["pkg", true],
    ["craft-common-store-local/store", true],
    ["pkg", true],
  ]);
});

test("packageNameOf resolves scoped and unscoped specifiers and rejects non-packages", () => {
  assert.equal(packageNameOf("@craft/capability-memory/contribution"), "@craft/capability-memory");
  assert.equal(packageNameOf("craft-common-base/workflow"), "craft-common-base");
  assert.equal(packageNameOf("./local.ts"), null);
  assert.equal(packageNameOf("node:fs"), null);
});

test("baseline: a new key, a grown count and a stale entry all fail; a shrunk count only warns", () => {
  const finding = (key: string, count: number) => ({ kind: key.split("|")[0]!, key, owner: "o", target: "t", count, detail: "", files: [] });
  const baseline = {
    "keep|o|t": { count: 5, reason: "accepted" },
    "shrink|o|t": { count: 5, reason: "accepted" },
    "gone|o|t": { count: 1, reason: "no longer matches reality" },
  };
  const result = compareBaseline([finding("keep|o|t", 5), finding("shrink|o|t", 3), finding("new|o|t", 1)], baseline);
  assert.deepEqual(result.regressions.map((item) => item.key), ["new|o|t"]);
  assert.deepEqual(result.improvements.map((item) => item.key), ["shrink|o|t"]);
  assert.deepEqual(result.stale, ["gone|o|t"]);

  const grown = compareBaseline([finding("keep|o|t", 6)], { "keep|o|t": { count: 5, reason: "accepted" } });
  assert.deepEqual(grown.regressions.map((item) => item.key), ["keep|o|t"], "a count that grows is a regression, not a rounding difference");
});

test("baseline: swapping one violating file for another at equal count is a regression", () => {
  // The swap attack a count-only ledger cannot see: delete one violator, add a
  // different one, total unchanged. The reviewed file list closes it.
  const finding = (files: string[]) => ({ kind: "capability-io-leak", key: "capability-io-leak|o|t", owner: "o", target: "t", count: files.length, detail: "", files });
  const baseline = { "capability-io-leak|o|t": { count: 1, reason: "accepted", files: ["a.ts"] } };

  const swapped = compareBaseline([finding(["b.ts"])], baseline);
  assert.equal(swapped.regressions.length, 1, "a file the entry never reviewed is new debt");
  assert.match(swapped.regressions[0]!.detail, /new file\(s\): b\.ts/u);

  const partial = compareBaseline([finding(["a.ts", "b.ts"])], baseline);
  assert.equal(partial.regressions.length, 1, "adding a file to an accepted set is a regression");

  const reduced = compareBaseline([finding(["a.ts"])], baseline);
  assert.equal(reduced.regressions.length, 0);
  assert.equal(reduced.improvements.length, 0);

  const fixedOne = compareBaseline([finding([])], baseline);
  assert.equal(fixedOne.improvements.length, 1, "a file no longer violating is an improvement that asks for a tighter baseline");
});

test("an empty baseline reports every finding, so the gate cannot silently pass on first run", () => {
  const graph = model(
    [manifest("craft-common-base", { "craft-common-store-local": "1.0.0" }), manifest("craft-common-store-local")],
    [imp("craft-common-base", "craft-common-store-local")],
  );
  const result = compareBaseline(analyzePackageGraph(graph), {});
  assert.equal(result.regressions.length, 1);
});
