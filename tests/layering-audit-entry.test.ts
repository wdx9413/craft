import assert from "node:assert/strict";
import test from "node:test";
import { externalExportsForMissingPackages, externalSpecifiersFromSources } from "../scripts/ci/audit-layering-entry.ts";

test("missing installed packages are treated as external surfaces, not layer violations", () => {
  const declared = ["craft-common-base", "@craft/capability-context", "unrelated-package"];
  const installed = new Set(["craft-common-base"]);
  assert.deepEqual(externalExportsForMissingPackages(declared, installed), ["@craft/capability-context"]);
});

test("all installed packages produce no missing-package fallback", () => {
  assert.deepEqual(externalExportsForMissingPackages(["craft-common-base"], new Set(["craft-common-base"])), []);
});

test("package subpath imports without local source are external surfaces", () => {
  const sources = {
    "core/a.ts": `import { x } from '@craft/capability-context/capability'; import('craft-common-store-local/record-files'); import './local.ts';`,
    "core/local.ts": `export const x = 1;`,
  };
  assert.deepEqual(externalSpecifiersFromSources(sources, new Set(["craft-common-base"])), [
    "@craft/capability-context/capability",
    "craft-common-store-local/record-files",
  ]);
});

test("locally mapped package exports are not treated as external", () => {
  const sources = { "core/a.ts": `import { x } from 'craft-common-base';` };
  assert.deepEqual(externalSpecifiersFromSources(sources, new Set(["craft-common-base"])), []);
});
