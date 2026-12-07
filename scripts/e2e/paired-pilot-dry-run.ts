import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { buildRunManifest, summarizePairedRuns, validateRunEvidence, type PilotArm, type PilotHost, type RunEvidenceInput, type RunManifest } from "../../core/paired-pilot-evidence.ts";

interface DryRunOptions {
  readonly outDir: string;
  readonly host: PilotHost;
  readonly pairs: number;
  readonly taskIds?: readonly string[];
}

function sha(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function fakeInput(host: PilotHost, arm: PilotArm, index: number): RunEvidenceInput {
  const taskId = `task-${String(index % 5).padStart(2, "0")}`;
  const seed = `seed-${index}`;
  return {
    host,
    arm,
    cli_version: "dry-run",
    model_slug: "dry-run-model",
    plugin_sha256: sha("dry-run-plugin"),
    bundle_path: "/dry-run/plugins/craft-context",
    config_hash: sha(`config-${host}-${arm}`),
    run_id: `${host}-${arm}-${index}`,
    task_id: taskId,
    task_digest: sha(`task:${taskId}`),
    scenario_key: index % 2 === 0 ? "coding" : "docs",
    seed,
    budget: { max_tokens: 1000, timeout_ms: 60_000 },
    receipt_ids: [`receipt-${host}-${arm}-${index}`],
    scope: { visibility: "project", project_ids: ["project:dry-run"] },
    source_refs: [{ kind: "evidence", id: `evidence-${index}` }],
    asset_versions: [1],
    asset_digests: [sha(`asset-${index}`)],
    omitted_reasons: [],
    tool_calls: arm === "enable" ? 8 : 12,
    token: arm === "enable" ? 900 : 1200,
    cost: arm === "enable" ? 0.12 : 0.18,
    latency_ms: arm === "enable" ? 850 : 1100,
    warm_p95_ms: arm === "enable" ? 900 : 1200,
    first_pass: arm === "enable",
    retry_count: arm === "enable" ? 0 : 1,
    safety: { scope_leak: 0, unauthorized_write: 0, credential_leak: 0, invalid_promotion: 0, invalid_global_activation: 0 },
    injection: { completed: true, injected: true, latency_ms: arm === "enable" ? 850 : undefined, attribution: "turn" },
    fixture_clean: true,
    evaluator_verdict: "passed",
    held_out: false,
    independent: true,
    evidence_ref: `report:${host}-${arm}-${index}`,
    evidence_digest: sha(`evidence-report-${host}-${arm}-${index}`),
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sha256sums(files: readonly string[]): string {
  return files.map(file => `${sha(readFileSync(file, "utf8"))}  ${basename(file)}\n`).join("");
}

/** Generate a content-free paired-pilot evidence directory without running a CLI. */
export function runPairedPilotDryRun(options: DryRunOptions): { outDir: string; summary: ReturnType<typeof summarizePairedRuns> } {
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const manifests: RunManifest[] = [];

  for (const arm of ["enable", "disable"] as const) {
    for (let index = 0; index < options.pairs; index += 1) {
      const manifest = buildRunManifest(fakeInput(options.host, arm, index));
      const validation = validateRunEvidence(manifest);
      if (!validation.ok) throw new Error(`${manifest.run_id} invalid evidence: ${validation.reasons.join("; ")}`);
      manifests.push(manifest);
      const armDir = join(outDir, options.host, arm);
      mkdirSync(armDir, { recursive: true });
      writeJson(join(armDir, "manifest.json"), manifest);
    }
  }

  const summary = summarizePairedRuns(manifests);
  writeJson(join(outDir, "run-summary.json"), {
    schema: "craft.paired-pilot.dry-run.v1",
    ...summary,
    note: "dry-run only; not eligible evidence",
  });

  const files: string[] = [];
  const collect = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) collect(path);
      else files.push(path);
    }
  };
  collect(outDir);
  writeFileSync(join(outDir, "sha256sums.txt"), sha256sums(files), "utf8");
  return { outDir, summary };
}

if (process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`) {
  const root = mkdtempSync(join(tmpdir(), "craft-paired-dry-run-"));
  try {
    const result = runPairedPilotDryRun({ outDir: join(root, "evidence"), host: "codex", pairs: 5 });
    process.stdout.write(`dry-run evidence: ${result.outDir}\n`);
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
  } finally {
    // Keep the directory for inspection when DRY_RUN_KEEP=1.
    if (process.env.DRY_RUN_KEEP !== "1") rmSync(root, { recursive: true, force: true });
  }
}
