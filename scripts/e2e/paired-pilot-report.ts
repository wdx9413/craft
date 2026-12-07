import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildPairedAcceptanceReport } from "../../core/self-evolution-acceptance.ts";
import type { RunManifest } from "../../core/paired-pilot-evidence.ts";
import { FileGovernanceStore } from "../../core/self-evolution/storage.ts";

function manifestsIn(directory: string): RunManifest[] {
  const found: RunManifest[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/^manifest-\d+\.json$/u.test(entry.name)) {
        const manifest = JSON.parse(readFileSync(path, "utf8")) as RunManifest;
        // Warm-up manifests are infrastructure for the pilot, not pilot evidence.
        if (manifest.task_id?.startsWith("warm-up") === true) continue;
        found.push(manifest);
      }
    }
  };
  visit(resolve(directory));
  return found;
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const evidence = option("--evidence");
const governance = option("--governance");
const out = option("--out");
if (!evidence || !governance || !out) {
  throw new Error("usage: paired-pilot-report.ts --evidence <dir> --governance <file> --out <file>");
}
const manifests = manifestsIn(evidence);
if (!manifests.length) throw new Error(`no paired manifests under ${evidence}`);
const records = new FileGovernanceStore({ filePath: resolve(governance) }).list("self_evolution_governance", 10_000) as never[];
const report = buildPairedAcceptanceReport({
  manifests,
  records,
  rejected_candidates: Number(option("--rejected-candidates") ?? 0),
  revoked_assets: Number(option("--revoked-assets") ?? 0),
});
mkdirSync(dirname(resolve(out)), { recursive: true });
writeFileSync(resolve(out), `${JSON.stringify({ manifests: manifests.length, report }, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ manifests: manifests.length, passed: report.passed, checks: report.checks }, null, 2)}\n`);
