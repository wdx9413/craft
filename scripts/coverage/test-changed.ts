import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { stripTypeScriptTypes } from 'node:module';
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import ts from "typescript";
import { selectGateGroups, type SelectableGroup } from "./coverage-gate-select.ts";
import { assessCoverage, executableLines, type Changes, type DailyRules, type FileCoverage } from "./coverage-incremental.ts";

const root = process.cwd();
const maxBuffer = 16 * 1024 * 1024;
const git = (...args: string[]) => execFileSync("git", ["--literal-pathspecs", ...args], { encoding: "utf8", maxBuffer });
const read = (file: string) => readFileSync(file, "utf8");
const local = (file: string) => relative(root, file).replaceAll("\\", "/");

function plan(base: string) {
  const { groups, incremental = {} }: { groups: SelectableGroup[]; incremental?: DailyRules } = JSON.parse(read("tests/coverage-gates.json"));
  const available = new Set(readdirSync("tests", { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".test.ts"))
    .map(entry => `tests/${entry.name}`));
  // Real gateway calls are opt-in even when a developer already has credentials in the environment.
  const live = 'tests/e2e-governed-loop.test.ts';
  available.delete(live);
  const tests = new Set<string>();
  const changes: Changes = new Map();
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"];
  const paths = git(...diff, "--name-status", "-z", base, "--").split("\0");
  const files = new Map<string, string>();
  for (let i = 0; paths[i];) {
    const status = paths[i++];
    const old = paths[i++];
    if (status === "U") throw new Error(`Unresolved change: ${old}`);
    files.set(status.startsWith("R") ? paths[i++] : old, status === "D" ? "" : old);
  }
  const untracked = new Set(git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean));
  for (const file of untracked) files.set(file, file);
  if (files.has(live)) throw new Error(`${live} needs a configured gateway. Run pnpm run test:e2e explicitly.`);
  const importers = new Map<string, Set<string>>();
  for (const test of available) {
    const source = read(test);
    const imports = (code: string) => ts.preProcessFile(code).importedFiles.map(dep => local(resolve(dirname(test), dep.fileName)));
    if (!imports(source).some(file => files.has(file))) continue;
    for (const file of imports(stripTypeScriptTypes(source))) {
      if (!files.has(file)) continue;
      if (!importers.has(file)) importers.set(file, new Set());
      importers.get(file)!.add(test);
    }
  }
  for (const [file, old] of files) {
    if (available.has(file)) { tests.add(file); continue; }
    if (file.startsWith("tests/") || /\.d\.[cm]?ts$/u.test(file)) continue;
    if (/\.(?:py|sh|ps1|java|rs|go|vue|svelte)$/u.test(file)) throw new Error(`Unsupported source for c8: ${file}`);
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file)) continue;
    if (old) {
      if (local(realpathSync(file)) !== file) throw new Error(`Expected regular source: ${file}`);
      const patch = untracked.has(file) ? undefined : git(...diff, "--text", "--unified=0", "--inter-hunk-context=0", base, "--", ...new Set([old, file]));
      const lines = executableLines(file, read(file), patch);
      if (lines.size) changes.set(file, lines);
    }
    if (!changes.has(file)) console.log(`N/A   ${file} (no added executable lines)`);
    const related = selectGateGroups(groups, [file]).groups.flatMap(group => group.tests);
    related.push(...incremental[file]?.tests ?? []);
    const sameName = `tests/${basename(file, extname(file))}.test.ts`;
    if (available.has(sameName)) related.push(sameName);
    related.push(...importers.get(file) ?? []);
    if (!related.length) throw new Error(`No related tests for ${file}. Register tests in tests/coverage-gates.json`);
    for (const test of related) {
      if (!available.has(test)) throw new Error(`Missing test ${test} for ${file}`);
      tests.add(test);
    }
  }
  if (!tests.size) throw new Error("No related tests selected. Check the working tree or specify --base <ref>.");
  return { tests: [...tests].sort(), changes, incremental };
}

const run = promisify(execFile);
async function runTest(test: string, directory: string) {
  console.log(`RUN   ${test}`);
  // `node --test` can count the file itself when it registers no cases. Require the module's actual TAP counts.
  const temp = mkdtempSync(join(directory, 'case-'));
  const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, NODE_V8_COVERAGE: join(directory, 'raw') };
  const { stdout } = await run(process.execPath, ['--experimental-strip-types', '--test-reporter=tap', test], { maxBuffer, env })
    .catch(error => {
      process.stderr.write(error.stdout + error.stderr);
      throw new Error(`Test failed: ${test}`);
    });
  const count = Number(stdout.match(/^# tests \d+\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail 0$/mu)?.[1]);
  if (!count) throw new Error(`No passing tests in ${test}`);
  console.log(`      ${test}: ${count} passed`);
  return count;
}

async function main() {
  const args = process.argv.slice(2);
  const { values: { base, help, list } } = parseArgs({ args: args[0] === "--" ? args.slice(1) : args, options: {
    base: { type: "string", default: "HEAD" }, help: { type: "boolean", short: "h" }, list: { type: 'boolean' },
  } });
  if (help) return console.log(`pnpm test [-- --base <ref> --list]
--list 只列关联测试，不执行。真实模型测试须显式运行 pnpm run test:e2e。
默认比较 HEAD 与工作区，包含暂存、未暂存和未跟踪文件。仅运行清单关联、同名或直接导入的测试及改动的测试。
按风险分别检查 Git 增量行和 c8 分支，路径风险与补充测试可在 tests/coverage-gates.json 的 incremental 中声明。
未选到测试、测试未实际执行、缺少报告或覆盖不足时返回非零。无新增可执行行时覆盖率显示 N/A。
完整构建和严格检查用 pnpm run test:full，原整文件覆盖诊断用 pnpm run test:coverage。`);
  if (!base.trim()) throw new Error("--base requires a Git reference");
  const tree = git("rev-parse", "--verify", "--end-of-options", `${base}^{tree}`).trim();
  console.log(`Git ${base} (${tree}) -> working tree including untracked files. Full diagnostics: pnpm run test:full`);
  const { tests, changes, incremental } = plan(tree);
  if (list) return console.log(tests.join('\n'));
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'craft-diff-'));
  const raw = join(directory, 'raw');
  try {
    const queue = tests.values();
    const failures: string[] = [];
    let passed = 0;
    async function worker() {
      for (const test of queue) {
        try { const count = await runTest(test, directory); passed += count; }
        catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, tests.length) }, worker));
    console.log(`${tests.length} test files, ${passed} passed, ${failures.length} failed files`);
    if (failures.length) {
      for (const failure of failures) console.error(`FAIL  ${failure}`);
      process.exitCode = 1;
    }
    if (!changes.size) return console.log("Coverage N/A (no added executable lines)");
    // The version gate is itself a CLI. Its unit test imports only the catalog validator.
    if (changes.has("scripts/ci/check-version.ts")) {
      execFileSync(process.execPath, ["--experimental-strip-types", "scripts/ci/check-version.ts"], { stdio: "inherit", env: { ...process.env, NODE_V8_COVERAGE: raw } });
    }
    const files = [...changes.keys()];
    execFileSync(process.execPath, [fileURLToPath(import.meta.resolve("c8/bin/c8.js")), "report", "--reporter=json",
      `--temp-directory=${raw}`, `--reports-dir=${directory}`, ...files.map(file => `--include=${file}`),
      ...Array.from(new Set(files.map(file => `--extension=${extname(file)}`)))], { stdio: "inherit" });
    const report: Record<string, FileCoverage> = JSON.parse(read(join(directory, "coverage-final.json")));
    const byPath = Object.fromEntries(Object.entries(report).map(([path, data]) => [local(path), data]));
    for (const group of assessCoverage(changes, incremental, byPath)) {
      const branches = group.branches ? `${group.coveredBranches}/${group.branches}` : "N/A";
      console.log(`${group.ok ? "PASS" : "FAIL"}  ${group.risk} lines ${group.coveredLines}/${group.lines} (min ${group.lineThreshold}%) branches ${branches} (min ${group.branchThreshold}%) | ${group.files.join(", ")}`);
      if (group.missedLines.length) console.log(`      uncovered lines: ${group.missedLines.join(", ")}`);
      if (group.missedBranches.length) console.log(`      uncovered branches: ${group.missedBranches.join(", ")}`);
      if (!group.ok) process.exitCode = 1;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
