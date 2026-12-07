#!/usr/bin/env node
/**
 * Monolith growth budget.
 *
 * The façade, tool catalog and action handler table are the three files whose
 * size is a direct measure of architectural debt. A capability extraction that
 * adds a method here has not actually moved responsibility out of the core; a
 * new tool that lands in the catalog rather than a capability has the same
 * problem. Freeze the current line counts so growth must be justified by an
 * explicit budget update in the same diff that removes lines elsewhere.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "..");
const BUDGET = {
  "core/application/craft-service.ts": 8316,
  "core/mcp/tool-catalog.ts": 1514,
  "core/application/actions/action-handlers.ts": 1089,
};

const violations = [];
for (const [rel, limit] of Object.entries(BUDGET)) {
  const lines = readFileSync(resolve(root, rel), "utf8").split("\n").length - 1;
  if (lines > limit) violations.push(`${rel}: ${lines} lines (budget ${limit})`);
  console.log(`monolith budget: ${rel} = ${lines}/${limit}`);
}
if (violations.length) {
  console.error(`monolith budget exceeded:\n  ${violations.join("\n  ")}`);
  process.exitCode = 1;
}
