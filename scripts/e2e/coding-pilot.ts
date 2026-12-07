import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runClaudeSmoke } from "./claude-smoke.ts";
import { runCodexSmoke } from "./codex-smoke.ts";
import { fixtureFor, judgeTask, PILOT_MEMORY, PILOT_TASKS, type PilotTask } from "./coding-pilot-tasks.ts";

process.env.CRAFT_GIT_TIMEOUT_MS = process.env.CRAFT_GIT_TIMEOUT_MS ?? "15000";
const ROOT = resolve(process.env.CODING_PILOT_OUT ?? ".scratch/coding-pilot-v1");
const PLUGIN = resolve("D:/documents/project/mytest/craft-marketplace/plugins/craft-context");

function selectedTasks(): PilotTask[] {
  const only = process.env.CODING_PILOT_TASKS?.split(",").map(value => value.trim()).filter(Boolean);
  return only?.length ? PILOT_TASKS.filter(task => only.includes(task.id)) : [...PILOT_TASKS];
}

function repetition(): number {
  const value = Number(process.env.CODING_PILOT_REPEAT ?? 1);
  return Number.isSafeInteger(value) && value >= 1 ? Math.min(value, 20) : 1;
}

async function runArm(host: "claude" | "codex", arm: "enable" | "disable", task: PilotTask, repeat: number): Promise<Record<string, unknown>> {
  const projectRoot = mkdtempSync(join(tmpdir(), `coding-pilot-${task.id}-${host}-${arm}-`));
  const outDir = join(ROOT, host, arm, `${task.id}--r${repeat}`);
  mkdirSync(outDir, { recursive: true });
  try {
    fixtureFor(task, projectRoot);
    // A warm-up prompt per arm keeps the Craft supervisor and service hot. The
    // measured task then runs against a warm runtime, so `warm_p95` is a real
    // warm latency rather than a cold-start time dominated by service_open_ms.
    const warmUp = { id: `warm-up-${host}`, prompt: "Reply with the single word: READY.", expected: "READY" };
    const options = {
      outDir, pluginDir: PLUGIN, arm, projectRoot, timeoutMs: host === "claude" ? 240_000 : 300_000,
      ...(host === "codex" ? { write: true } : {}),
      tasks: [warmUp, { id: task.id, prompt: task.prompt, expected: "DONE" }],
      ...(arm === "enable" ? { memory: PILOT_MEMORY } : {}),
    };
    const result = host === "claude" ? await runClaudeSmoke(options) : await runCodexSmoke(options);
    const verdict = judgeTask(task, projectRoot, outDir);
    const run = (result.results[1] ?? {}) as Record<string, unknown>;
    const record = {
      host, arm, task_id: task.id, task_kind: task.kind, repeat,
      transport: run, judge: verdict,
      passed: verdict.passed && run.transport_passed === true,
      // Only an enable run that both injected and passed the hidden judge is
      // evidence of memory value; a disable pass would mean the task leaked.
      evidence: arm === "enable"
        ? verdict.passed === true && run.pilot_evidence_valid === true
        : verdict.passed === false,
    };
    writeFileSync(join(outDir, "verdict.json"), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    try { rmSync(projectRoot, { recursive: true, force: true }); } catch { /* Detached supervisors may still hold a lock briefly. */ }
  }
}

const tasks = selectedTasks();
const repeat = repetition();
const hosts = (process.env.CODING_PILOT_HOSTS ?? "claude,codex").split(",").filter((host): host is "claude" | "codex" => host === "claude" || host === "codex");
const arms = (process.env.CODING_PILOT_ARMS ?? "enable,disable").split(",").filter((arm): arm is "enable" | "disable" => arm === "enable" || arm === "disable");
const results: Record<string, unknown>[] = [];
for (const task of tasks) {
  for (const host of hosts) {
    for (const arm of arms) {
      for (let index = 1; index <= repeat; index += 1) {
        try { results.push(await runArm(host, arm, task, index)); }
        catch (error) { results.push({ host, arm, task_id: task.id, repeat: index, error: error instanceof Error ? error.message : String(error) }); }
      }
    }
  }
}
writeFileSync(join(ROOT, "run-summary.json"), `${JSON.stringify({
  schema: "craft.coding-pilot.v2",
  note: "paired coding pilot; enable evidence requires prompt injection and a clean fixture",
  tasks: tasks.map(task => task.id), repeat, hosts, arms, results,
}, null, 2)}\n`);
const summary = results.map(result => ({
  host: result.host, arm: result.arm, task: result.task_id, repeat: result.repeat,
  passed: result.passed, evidence: result.evidence, error: result.error,
}));
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
