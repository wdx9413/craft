#!/usr/bin/env node
/**
 * `audit:package-graph` — the package-level boundary gate.
 *
 * Scans all six repositories, builds the declared-vs-imported graph, and
 * compares it with a reviewed baseline. Exits non-zero on any *new* debt.
 *
 * Why a baseline and not a clean gate: the defects are real (see
 * `docs/architecture/dependency-design.md`) and removing them is a staged
 * migration across published packages, not one commit. A gate that fails on day
 * one gets disabled on day two, so the gate enforces the property that matters
 * during the migration — **the number may go down, never up** — and the baseline
 * records why each existing violation is tolerated.
 *
 * Usage:
 *   node --experimental-strip-types scripts/ci/audit-package-graph.ts
 *   node --experimental-strip-types scripts/ci/audit-package-graph.ts --json
 *   node --experimental-strip-types scripts/ci/audit-package-graph.ts --write-baseline
 *
 * `--write-baseline` is deliberately not wired into any npm script: refreshing
 * the baseline is a review decision, and a one-command refresh would let a
 * regression launder itself into the baseline. Regenerating drops every reason
 * to a placeholder, so the diff is visible in review.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  analyzePackageGraph, compareBaseline, detectStorageInternals, extractImports, isCraftPackage,
  packageNameOf, type Baseline, type CraftManifest, type FileFact, type Finding, type GraphModel, type ImportFact,
} from "./package-graph.ts";

const REPOS = ["craft", "craft-common", "craft-capability", "craft-workbench", "craft-eval", "craft-marketplace"] as const;
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "target", "coverage", ".craft_data", "vendor", "legacy", "gen", "resources",
  "node_modules.broken-backup", ".turbo", ".scratch", "craft_eval",
]);
const SOURCE = /\.(?:ts|tsx|js|mjs|cjs)$/u;

const repoRoot = process.env.CRAFT_BOUNDARY_ROOT ?? resolve(import.meta.dirname, "..", "..", "..");
const baselinePath = join(resolve(import.meta.dirname, "..", ".."), "scripts", "ci", "package-graph-baseline.json");

type Collected = { manifests: CraftManifest[]; files: string[] };

function collect(dir: string, repo: string, found: Collected): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collect(full, repo, found);
    } else if (entry.name === "package.json") {
      let manifest: Record<string, unknown>;
      try { manifest = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>; } catch { continue; }
      const name = typeof manifest.name === "string" ? manifest.name : "";
      if (!name) continue;
      const field = (key: string): Record<string, string> =>
        (manifest[key] && typeof manifest[key] === "object" ? manifest[key] : {}) as Record<string, string>;
      found.manifests.push({
        dir: relative(repoRoot, dirname(full)).split("\\").join("/"),
        repo,
        name,
        version: typeof manifest.version === "string" ? manifest.version : "0.0.0",
        dependencies: field("dependencies"),
        devDependencies: field("devDependencies"),
        peerDependencies: field("peerDependencies"),
        optionalDependencies: field("optionalDependencies"),
      });
    } else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      // `craft-capability` and `craft-common` emit sibling `.js` next to every
      // `.ts` (gitignored, but present after any local build). Counting both
      // doubles the finding and makes the baseline depend on whether someone
      // built recently, so the emitted copy is skipped when its source exists.
      if (/\.(?:js|mjs|cjs)$/u.test(entry.name)) {
        const stem = entry.name.replace(/\.(?:js|mjs|cjs)$/u, "");
        if (existsSync(join(dir, `${stem}.ts`)) || existsSync(join(dir, `${stem}.tsx`))) continue;
      }
      found.files.push(full);
    }
  }
}

const collected: Collected = { manifests: [], files: [] };
for (const repo of REPOS) collect(resolve(repoRoot, repo), repo, collected);

// A source file belongs to the nearest enclosing manifest. Sorted longest-dir
// first so a nested package never loses its files to the workspace root.
const manifestsByDepth = [...collected.manifests].sort((a, b) => b.dir.length - a.dir.length);
const ownerOf = (file: string): CraftManifest | null => {
  const repoPath = relative(repoRoot, file).split("\\").join("/");
  return manifestsByDepth.find((manifest) => repoPath === manifest.dir || repoPath.startsWith(`${manifest.dir}/`)) ?? null;
};
const isTest = (repoPath: string): boolean => /(?:^|\/)(?:tests?|__tests__)\//u.test(repoPath) || /\.test\.[cm]?[jt]sx?$/u.test(repoPath);

const imports: ImportFact[] = [];
const files: FileFact[] = [];
for (const file of collected.files) {
  const owner = ownerOf(file);
  if (!owner) continue;
  const repoPath = relative(repoRoot, file).split("\\").join("/");
  const test = isTest(repoPath);
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { continue; }
  for (const { specifier, runtime } of extractImports(repoPath, text)) {
    const name = packageNameOf(specifier);
    if (!name || !isCraftPackage(name)) continue;
    imports.push({ file: repoPath, owner: owner.name, target: name, runtime, test });
  }
  files.push({ file: repoPath, owner: owner.name, test, ioLeaks: test ? [] : detectStorageInternals(text) });
}

const model: GraphModel = { manifests: collected.manifests, imports, files };
const findings = analyzePackageGraph(model);

if (process.argv.includes("--write-baseline")) {
  // Preserve the reviewed reason for a key that already exists: the reason is
  // the only part of the ledger a human wrote, and losing it on every refresh
  // would make the baseline worthless. A brand-new key still needs a reason, so
  // it lands as a visible TODO in the diff.
  const previous: Baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline
    : {};
  const next: Record<string, { count: number; reason: string; files: string[] }> = {};
  for (const item of findings) {
    next[item.key] = {
      count: item.files.length || item.count,
      reason: previous[item.key]?.reason ?? "TODO: explain why this debt is tolerated",
      files: [...item.files],
    };
  }
  writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`package-graph: wrote baseline with ${findings.length} entr${findings.length === 1 ? "y" : "ies"} to ${relative(repoRoot, baselinePath)}`);
  process.exit(0);
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ findings, counts: countByKind(findings) }, null, 2));
  process.exit(0);
}

function countByKind(items: readonly Finding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  return counts;
}

const baseline: Baseline = existsSync(baselinePath)
  ? JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline
  : {};

const { regressions, improvements, stale } = compareBaseline(findings, baseline);
console.log(`package-graph: ${collected.manifests.length} package(s), ${collected.files.length} source file(s), ${findings.length} finding(s)`);
for (const [kind, count] of Object.entries(countByKind(findings)).sort()) {
  console.log(`  ${kind}: ${count}`);
}

for (const item of regressions) {
  console.error(`package-graph: REGRESSION: ${item.kind}: ${item.owner} -> ${item.target} (${item.count} file(s), baseline ${baseline[item.key]?.count ?? 0})`);
  console.error(`  ${item.detail}`);
  for (const file of item.files.slice(0, 5)) console.error(`  at ${file}`);
}
for (const key of stale) {
  console.error(`package-graph: STALE BASELINE: ${key} no longer matches any finding; the entry is now fiction. Run with --write-baseline and review the diff.`);
}
for (const item of improvements) {
  console.log(`package-graph: improved: ${item.key} ${baseline[item.key]?.count ?? 0} -> ${item.count}; tighten the baseline.`);
}

if (regressions.length || stale.length) {
  console.error(`package-graph audit: ${regressions.length} regression(s), ${stale.length} stale baseline entr${stale.length === 1 ? "y" : "ies"}`);
  process.exitCode = 1;
} else {
  console.log(`package-graph audit: clean against baseline (${Object.keys(baseline).length} accepted entr${Object.keys(baseline).length === 1 ? "y" : "ies"}, ${improvements.length} improvable)`);
}
