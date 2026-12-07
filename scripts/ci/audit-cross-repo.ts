#!/usr/bin/env node
/**
 * Cross-repository boundary audit.
 *
 * Fails when a repo reaches into a sibling repo by filesystem instead of by npm
 * package. Covers the three forms that actually occur in this codebase:
 *
 *   1. import / require / dynamic import with a relative specifier that resolves
 *      into another repository;
 *   2. `new URL("<relative>", import.meta.url)` loader maps;
 *   3. `file:` dependency specs and workspace links in package manifests.
 *
 * Generated output (`dist/`, `node_modules/`, build dirs) is skipped: it is not
 * the authored source and would otherwise report historical imports forever.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const REPOS = ["craft", "craft-common", "craft-capability", "craft-workbench", "craft-eval", "craft-marketplace"];
/** Required manifests per repository; an absent required manifest is a violation, not a skip. */
const REQUIRED_MANIFESTS: Record<string, string[]> = Object.fromEntries(
  REPOS.map((repo) => [repo, repo === "craft-marketplace" ? ["release.json"] : ["package.json"]]),
);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "target", "coverage", ".craft_data", "vendor", "legacy", "gen", "resources"]);
const SOURCE_FILE = /\.(?:ts|tsx|js|mjs|cjs)$/u;

const repoRoot = process.env.CRAFT_BOUNDARY_ROOT ?? resolve(import.meta.dirname, "..", "..", "..");
const repoOf = (absolutePath: string): string | null => {
  const rel = relative(repoRoot, absolutePath).split("\\").join("/");
  const first = rel.split("/")[0];
  return REPOS.includes(first) ? first : null;
};

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && SOURCE_FILE.test(entry.name)) out.push(full);
  }
  return out;
}

type Finding = { kind: string; repo: string; file: string; detail: string };
const findings: Finding[] = [];
const add = (kind: string, repo: string, file: string, detail: string) => findings.push({ kind, repo, file: relative(repoRoot, file).split("\\").join("/"), detail });
const scannedFiles: Record<string, number> = Object.fromEntries(REPOS.map((repo) => [repo, 0]));

if (!existsSync(repoRoot)) {
  add("root-missing", "-", repoRoot, `boundary root does not exist: ${repoRoot}`);
}

const IMPORT = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)(["'])(\.[^"']+)\1/gu;
const URL_MAP = /new\s+URL\(\s*(["'])(\.[^"']+)\1\s*,\s*import\.meta\.url\s*\)/gu;

for (const repo of REPOS) {
  const repoDir = resolve(repoRoot, repo);
  if (!existsSync(repoDir)) {
    add("repo-missing", repo, repoDir, "repository directory is missing; a skipped scan is not a clean audit");
    continue;
  }
  for (const file of walk(repoDir)) {
    let text;
    try { text = readFileSync(file, "utf8"); } catch (error) {
      add("read-failure", repo, file, `cannot read source file: ${String(error)}`);
      continue;
    }
    scannedFiles[repo] = (scannedFiles[repo] ?? 0) + 1;

    for (const pattern of [IMPORT, URL_MAP]) {
      for (const match of text.matchAll(pattern)) {
        const spec = match[2];
        const target = resolve(dirname(file), spec);
        const targetRepo = repoOf(target);
        if (targetRepo && targetRepo !== repo) add("cross-repo-path", repo, file, `${spec} -> ${targetRepo}`);
      }
    }
  }

  for (const manifestName of REQUIRED_MANIFESTS[repo] ?? []) {
    const manifestPath = resolve(repoDir, manifestName);
    if (!existsSync(manifestPath)) {
      add("manifest-missing", repo, manifestPath, `${manifestName} is required; a skipped manifest is not a clean audit`);
      continue;
    }
    if (manifestName !== "package.json") continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (typeof spec === "string" && /^(?:file|link|portal):/u.test(spec)) add("file-dependency", repo, manifestPath, `${field}.${name}: ${spec}`);
      }
    }
  }

  const workspacePath = resolve(repoDir, "pnpm-workspace.yaml");
  if (existsSync(workspacePath)) {
    const text = readFileSync(workspacePath, "utf8");
    if (/linkWorkspacePackages:\s*true/u.test(text)) add("workspace-linking", repo, workspacePath, "linkWorkspacePackages must stay false");
  }

  if ((scannedFiles[repo] ?? 0) === 0) {
    add("empty-scan", repo, repoDir, "no source files scanned; a zero-file audit cannot be clean");
  }
}

if (findings.length) {
  for (const f of findings) console.error(`cross-repo: ${f.kind}: ${f.file}: ${f.detail}`);
  console.error(`cross-repo audit: ${findings.length} violation(s)`);
  process.exitCode = 1;
} else {
  const counts = REPOS.map((repo) => `${repo}=${scannedFiles[repo]}`).join(" ");
  console.log(`cross-repo audit: clean (0 violations across ${REPOS.length} repositories; scanned ${counts})`);
}
