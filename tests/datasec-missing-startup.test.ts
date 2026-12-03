import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

async function missingDataSecFixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-missing-datasec-"));
  const loader = join(root, "missing-loader.mjs");
  await writeFile(loader, `export async function resolve(specifier, context, next) {
    if (specifier.startsWith('@craft/capability-datasec')) {
      const error = new Error("Cannot find package '@craft/capability-datasec'"); error.code = 'ERR_MODULE_NOT_FOUND'; throw error;
    }
    return next(specifier, context);
  }\n`);
  const sourceLoader = fileURLToPath(new URL("../.scratch/context-self-evolution-foundations/verification/local-source-loader.mjs", import.meta.url));
  const env = { ...process.env, NODE_NO_WARNINGS: "1", NODE_OPTIONS: `--experimental-loader=${sourceLoader} --experimental-loader=${loader}` };
  const run = async (args: string[]) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const code = await new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("close", value => resolve(value ?? -1)); });
    return { code, stdout, stderr };
  };
  return { root, run, close: () => rm(root, { recursive: true, force: true }) };
}

test("normal MCP reports DataSec dependency missing and never starts", async () => {
  const f = await missingDataSecFixture();
  try {
    const entry = fileURLToPath(new URL("../bin/craft-mcp.ts", import.meta.url));
    const result = await f.run(["--experimental-strip-types", entry, "--surface", "component-context-daily"]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /DataSec dependency unavailable; learning is disabled/u);
  } finally { await f.close(); }
});

test("Supervisor rejects a real child environment missing DataSec before spawning Worker", async () => {
  const f = await missingDataSecFixture();
  try {
    const supervisor = pathToFileURL(fileURLToPath(new URL("../core/interfaces/learning-worker-supervisor.ts", import.meta.url))).href;
    const server = fileURLToPath(new URL("../bin/craft-mcp.ts", import.meta.url));
    const script = `const { startContextLearningWorker } = await import(${JSON.stringify(supervisor)});
      const failures = []; let spawned = false;
      const result = await startContextLearningWorker({ mode: 'component-context-daily', platform: 'darwin', server_entrypoint: ${JSON.stringify(server)},
        env: { ...process.env, CRAFT_DATA_DIR: ${JSON.stringify(f.root)}, CRAFT_LEARNING_WORKER_MODE: 'embedded' },
        spawn_process: () => { spawned = true; throw new Error('must not spawn'); }, on_failure: value => failures.push(value) });
      process.stdout.write(JSON.stringify({ failures, spawned, running: Boolean(result) }));`;
    const result = await f.run(["--experimental-strip-types", "--input-type=module", "-e", script]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { failures: ["datasec_dependency_unavailable"], spawned: false, running: false });
  } finally { await f.close(); }
});


test("other dependency failures expose only safe error metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-missing-other-"));
  try {
    const loader = join(root, "failure-loader.mjs");
    await writeFile(loader, `export async function resolve(specifier, context, next) {
      if (specifier.includes('mcp-stdio.ts')) { const error = new TypeError('private-secret-value'); error.code = 'ERR_TEST_FAILURE'; throw error; }
      return next(specifier, context);
    }`);
    const sourceLoader = fileURLToPath(new URL("../.scratch/context-self-evolution-foundations/verification/local-source-loader.mjs", import.meta.url));
    const entry = fileURLToPath(new URL("../bin/craft-mcp.ts", import.meta.url));
    const child = spawn(process.execPath, ["--experimental-strip-types", entry, "--surface", "component-context-daily"], {
      env: { ...process.env, NODE_NO_WARNINGS: "1", NODE_OPTIONS: `--experimental-loader=${sourceLoader} --experimental-loader=${loader}` }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = ""; child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const code = await new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("close", value => resolve(value ?? -1)); });
    assert.equal(code, 1); assert.match(stderr, /TypeError, ERR_TEST_FAILURE/u); assert.doesNotMatch(stderr, /private-secret-value/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("full MCP reports DataSec dependency missing and never starts", async () => {
  const f = await missingDataSecFixture();
  try {
    const entry = fileURLToPath(new URL("../bin/craft-mcp-full.ts", import.meta.url));
    const result = await f.run(["--experimental-strip-types", entry]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /DataSec dependency unavailable; learning is disabled/u);
  } finally { await f.close(); }
});

test("HTTP MCP reports DataSec dependency missing and never starts", async () => {
  const f = await missingDataSecFixture();
  try {
    const entry = fileURLToPath(new URL("../bin/craft-mcp-http.ts", import.meta.url));
    const result = await f.run(["--experimental-strip-types", entry, "--surface", "component-context-daily"]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /DataSec dependency unavailable; learning is disabled/u);
    assert.doesNotMatch(result.stderr, /listening on/u);
  } finally { await f.close(); }
});

test("HTTP MCP still starts normally with DataSec available", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-http-datasec-ready-"));
  const entry = fileURLToPath(new URL("../bin/craft-mcp-http.ts", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", entry, "--surface", "component-context-daily"], {
    env: { ...process.env, CRAFT_DATA_DIR: root, CRAFT_MCP_PORT: "0", CRAFT_CONTINUOUS_LEARNING: "0", NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "pipe", "pipe"] });
  try {
    const ready = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      const timeout = setTimeout(() => reject(new Error("HTTP MCP startup timed out")), 15_000);
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; if (stderr.includes("listening on")) { clearTimeout(timeout); resolve(stderr); } });
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("exit", code => { clearTimeout(timeout); reject(new Error(`HTTP MCP exited ${code}: ${stderr}`)); });
    });
    assert.match(ready, /listening on http:\/\/127\.0\.0\.1:\d+\/mcp/u);
  } finally { child.kill("SIGTERM"); await new Promise<void>(resolve => child.once("close", () => resolve())); await rm(root, { recursive: true, force: true }); }
});
