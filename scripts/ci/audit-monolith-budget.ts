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
 *
 * 2026-12-08: the dynamic workflow graph added eight tools. Its tool
 * declarations live in `core/mcp/workflow-graph-tools.ts` and its handlers in
 * `core/application/actions/workflow-graph-handlers.ts`, so the catalog and the
 * handler table grew by an import and a spread each rather than by eight
 * entries apiece. That is the whole growth: two lines in the catalog, two in
 * the handler table. The budget moves to match, and the next change must find
 * its lines somewhere else.
 *
 * 2026-12-09: the standalone `craft_codebase_usage_report` tool added one
 * declaration to the catalog and one handler entry. The budget moves to match.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "..");
const BUDGET = {
  "core/application/craft-service.ts": 8316,
  "core/mcp/tool-catalog.ts": 1518,
  "core/application/actions/action-handlers.ts": 1092,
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
