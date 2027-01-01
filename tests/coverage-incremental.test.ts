import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { assessCoverage, executableLines, riskFor, type FileCoverage } from "../scripts/coverage/coverage-incremental.ts";

const root = resolve(import.meta.dirname, "..");
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;

test("daily tests select changes while the explicit full run keeps the release gates", () => {
  assert.equal(scripts.test, "node --experimental-strip-types scripts/coverage/test-changed.ts");
  assert.match(scripts["test:full"], /run build .*run test:ts && pnpm run test:coverage-gates .*run test:plugin$/u);
  assert.match(scripts["test:coverage"], /coverage-gates\.ts --full/u);
});

test("only new executable lines count, including template expressions after erased TypeScript", () => {
  const source = "// comment\r\ninterface Shape { n: number }\r\nconst a = 1;\r\n/* comment */\r\nconst b = `n=${a}`;\r\nexport { b };\r\n";
  assert.deepEqual([...executableLines("core/x.ts", source)], [3, 5, 6]);
  const patch = "@@ -1 +1,2 @@\n@@ -4,0 +4,2 @@ comment\n@@ -7 +6,0 @@\n";
  assert.deepEqual([...executableLines("core/x.ts", source, patch)], [5]);
  assert.deepEqual([...executableLines("core/x.js", "export const a = 1;", "@@ -1 +1 @@")], [1]);
});

test("sensitive paths override lower declarations, including CLI modules with non-obvious names", () => {
  for (const name of ["user-auth", "authorization", "ApiKey", "oauth", "permission", "userCredentials", "isolation", "isolated", "sandbox", "model-egress", "outbound", "delete", "payment", "外发"]) {
    assert.equal(riskFor(`core/${name}.ts`, "low"), "critical", name);
  }
  const { incremental } = JSON.parse(readFileSync(join(root, "tests/coverage-gates.json"), "utf8"));
  for (const file of ["core/cli.ts", "core/interfaces/cli-tools.ts", "core/interfaces/cli-agent.ts", "core/cli-providers.ts", "core/model-gateway.ts"]) {
    assert.equal(riskFor(file, incremental[file]?.risk), "critical", file);
  }
  assert.equal(riskFor("core/stateMachine.ts", "low"), "high");
  assert.equal(riskFor("core/contract.ts", "critical"), "critical");
  assert.equal(riskFor("core/session.ts"), "normal");
  assert.throws(() => riskFor("core/session.ts", JSON.parse('"unknown"')), /Invalid risk/u);
});

function record(lines: number, branches: number): FileCoverage {
  const data: FileCoverage = { statementMap: {}, s: {}, branchMap: { 0: { loc: { start: { line: 1 } } } }, b: {} };
  for (let id = 0; id < 20; id++) {
    data.statementMap[id] = { start: { line: id + 1 } };
    data.s[id] = Number(id < lines);
  }
  data.b[0] = Array.from({ length: 20 }, (_, index) => Number(index < branches));
  return data;
}

const changed = new Set(Array.from({ length: 20 }, (_, index) => index + 1));
test("each tier checks lines and branch arms independently at the exact boundary", () => {
  for (const [risk, lines, branches] of [["low", 17, 15], ["normal", 18, 17], ["high", 19, 18], ["critical", 20, 20]] as const) {
    const evaluate = (data: FileCoverage) => assessCoverage(new Map([["a.ts", changed]]), { "a.ts": { risk } }, { "a.ts": data })[0];
    assert.equal(evaluate(record(lines, branches)).ok, true, risk);
    assert.equal(evaluate(record(lines - 1, 20)).ok, false, risk);
    assert.equal(evaluate(record(20, branches - 1)).ok, false, risk);
  }
  const groups = assessCoverage(new Map([["a.ts", changed], ["auth.ts", changed]]), {}, { "a.ts": record(18, 17), "auth.ts": record(20, 19) });
  assert.deepEqual(groups.map(group => [group.risk, group.ok]), [["normal", true], ["critical", false]]);
  assert.deepEqual(groups[1].missedBranches, ["auth.ts:1#0.19"]);
});

test("unreported changes are distinct from branches outside the diff", () => {
  const changes = new Map([["a.ts", new Set([2])]]);
  const data = record(2, 0);
  assert.deepEqual(assessCoverage(changes, {}, { "a.ts": data }).map(g => [g.ok, g.lines, g.branches]), [[true, 1, 0]]);
  assert.throws(() => assessCoverage(changes, {}, {}), /Missing c8 coverage for a.ts/u);
  delete data.s[1];
  assert.throws(() => assessCoverage(changes, {}, { "a.ts": data }), /Missing line data/u);
  data.s[1] = 1;
  changes.get("a.ts")!.add(1);
  delete data.b[0];
  assert.throws(() => assessCoverage(changes, {}, { "a.ts": data }), /Missing branch data/u);
});

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "craft-daily-tests-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(cwd, "core"));
  mkdirSync(join(cwd, "tests"));
  write("package.json", JSON.stringify({ type: "module" }));
  write("tests/coverage-gates.json", JSON.stringify({ groups: [{ name: "value", include: ["core/value.ts"], tests: ["tests/behavior.test.ts"] }] }));
  const untouched = "export function untouched(flag: boolean) {\n  if (flag) return 2;\n  throw Error('untouched');\n}\n";
  write("core/value.ts", untouched + "export const value = 0;\n");
  write("tests/behavior.test.ts", "import test from 'node:test'; import assert from 'node:assert/strict'; import {value} from '../core/value.ts'; test('value', () => assert.equal(value, 1));");
  write("tests/unrelated.test.ts", "throw Error('unrelated test selected');");
  git("add", ".");
  const base = git("write-tree");
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", join(root, "scripts/coverage/test-changed.ts"), ...args], {
      cwd, encoding: "utf8", timeout: 30_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  return { write, git, run, base, untouched };
}

test("the entrypoint measures staged, unstaged and untracked changes without running unrelated tests", t => {
  const { write, git, run, base, untouched } = fixture(t);
  write("core/value.ts", untouched + "export const value = 1;\n");
  git("add", "core/value.ts");
  write("core/value.ts", untouched + "export const value = 1;\nexport const other = 2;\n");
  write("core/新 auth.ts", "export const check = (ok: boolean) => ok ? 1 : 0;\n");
  write("tests/nested.test.ts", "import test from 'node:test'; import assert from 'node:assert/strict'; import {check} from '../core/新 auth.ts'; test('auth', () => { assert.equal(check(true), 1); assert.equal(check(false), 0); });");
  const pass = run("--", "--base", base);
  assert.equal(pass.status, 0, pass.output);
  assert.match(pass.output, /normal lines 2\/2 \(min 90%\) branches N\/A/u);
  assert.match(pass.output, /critical lines 1\/1 \(min 100%\)/u);
  assert.doesNotMatch(pass.output, /unrelated/u);
  assert.equal(pass.output.match(/RUN +tests\/nested.test.ts/gu)?.length, 1);
  write("tests/nested.test.ts", "import test from 'node:test'; import assert from 'node:assert/strict'; import {check} from '../core/新 auth.ts'; test('auth', () => assert.equal(check(true), 1));");
  const miss = run(`--base=${base}`);
  assert.equal(miss.status, 1, miss.output);
  assert.match(miss.output, /FAIL +critical.*branches/u);
  assert.match(miss.output, /uncovered branches: core\/新 auth.ts:1/u);
});

test('manifest, name and direct runtime import all count without automatically invoking a live model', t => {
  const { write, git, run, untouched } = fixture(t);
  const testSource = "import test from 'node:test'; import assert from 'node:assert/strict'; import {value} from '../core/value.ts'; test('direct', () => assert.equal(value, 1));";
  write('tests/importer.test.ts',testSource);
  write('tests/value.test.ts',testSource);
  write('tests/e2e-governed-loop.test.ts',testSource+"throw Error('needs explicit opt-in');");
  git('add','tests');
  const base=git('write-tree');
  write('core/value.ts',untouched+'export const value = 1;\n');
  const preview=run('--list','--base',base);
  assert.equal(preview.status,0,preview.output);
  assert.match(preview.output,/tests\/importer\.test\.ts/u);
  assert.doesNotMatch(preview.output,/RUN |passed|e2e-governed-loop/u);
  const runResult=run('--base',base);
  assert.equal(runResult.status,0,runResult.output);
  assert.match(runResult.output,/RUN +tests\/importer.test.ts/u);
  assert.match(runResult.output,/RUN +tests\/behavior.test.ts/u);
  assert.equal(runResult.output.match(/RUN +tests\/value.test.ts/gu)?.length,1);
  assert.doesNotMatch(runResult.output,/RUN +tests\/e2e-governed-loop/u);
  write('tests/e2e-governed-loop.test.ts',testSource);
  const live=run('--base',base);
  assert.equal(live.status,1);
  assert.match(live.output,/run test:e2e/iu);
});

test("an empty selection, unassociated source, empty test, failing test or missing report cannot pass", t => {
  const { write, run, base, untouched } = fixture(t);
  const rejected = (error: RegExp) => {
    const result = run("--base", base);
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, error);
  };
  rejected(/No related tests selected/u);
  const help = run("--help");
  assert.equal(help.status, 0, help.output);
  assert.match(help.output, /--base <ref>.*HEAD.*test:full.*test:coverage/su);
  write("core/other.ts", "export const other = 1;\n");
  rejected(/No related tests for core\/other.ts/u);
  write("tests/other.test.ts", "");
  rejected(/No passing tests in tests\/other/u);
  write("tests/other.test.ts", "import test from 'node:test'; test('failure', () => { throw Error('expected failure') });");
  rejected(/Test failed: tests\/other/u);
  write("tests/other.test.ts", "import test from 'node:test'; import assert from 'node:assert/strict'; import {value} from '../core/value.ts'; test('different source', () => assert.equal(value, 1));");
  write("core/value.ts", untouched + "export const value = 1;\n");
  rejected(/Missing c8 coverage for core\/other.ts/u);
});

test("test-only changes run without claiming coverage and unsupported code stays unverified", t => {
  const { write, run, base } = fixture(t);
  write("tests/only.test.ts", "import test from 'node:test'; import assert from 'node:assert/strict'; import {value} from '../core/value.ts'; test('initial', () => assert.equal(value, 0));");
  const testsOnly = run("--base", base);
  assert.equal(testsOnly.status, 0, testsOnly.output);
  assert.match(testsOnly.output, /1 test files, 1 passed, 0 failed files[\r\n]+Coverage N\/A/u);
  write("core/other.py", "print('outside node')\n");
  const unsupported = run("--base", base);
  assert.equal(unsupported.status, 1, unsupported.output);
  assert.match(unsupported.output, /Unsupported source for c8: core\/other.py/u);
});
