import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewLegacyProjectTrace } from "../scripts/legacy-project-trace-preflight.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "craft-trace-preview-"))), data = join(root, "data"), project = join(root, "project");
  const trace = join(project, ".craft_data", "trace"), shard = join(trace, "v1");
  mkdirSync(join(data, "context"), { recursive: true }); mkdirSync(shard, { recursive: true });
  const db = join(shard, "00.db"), catalog = join(data, "context", "publication.db");
  writeFileSync(db, "opaque trace content"); writeFileSync(catalog, "opaque catalog content");
  writeFileSync(join(project, ".craft_data", "knowledge.md"), "keep capability content");
  return { root, data, project, trace, db, catalog, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("preflight reports matching holders and catalogs without accessing their contents or mutating data", () => {
  const f = fixture();
  try {
    const mtime = lstatSync(f.db).mtimeMs;
    const scan = () => ({ status: "observed" as const, output: `p42\ncnode\nf3\nn${f.db}\np43\nccraft\nf4\nn${f.catalog}-wal\np44\ncother\nf5\nn${f.root}/elsewhere\n` });
    const result = previewLegacyProjectTrace(f.data, [f.project], scan);
    assert.equal(result.safe_to_apply, false); assert.equal(result.apply_available, false);
    assert.deepEqual(result.projects[0]!.shard_files, ["00.db"]);
    assert.deepEqual(result.holders.map(item => item.pid), [42, 43]);
    assert.equal(result.catalogs.some(item => item.path === f.catalog && item.status === "file"), true);
    assert.equal(lstatSync(f.db).mtimeMs, mtime); assert.equal(readFileSync(f.db, "utf8"), "opaque trace content");
    assert.equal(readFileSync(join(f.project, ".craft_data", "knowledge.md"), "utf8"), "keep capability content");
    assert.deepEqual(readdirSync(join(f.project, ".craft_data")).sort(), ["knowledge.md", "trace"]);
  } finally { f.close(); }
});

test("preflight fails closed on invalid roots, aliases, unsafe paths and unavailable process scans", () => {
  const f = fixture();
  try {
    assert.throws(() => previewLegacyProjectTrace("relative", [f.project]), /Absolute data root/u);
    assert.throws(() => previewLegacyProjectTrace(f.data, []), /Absolute data root/u);
    assert.throws(() => previewLegacyProjectTrace(f.data, [f.project, f.project]), /Duplicate project root/u);
    const unavailable = previewLegacyProjectTrace(f.data, [f.project], () => ({ status: "unavailable" }));
    assert.equal(unavailable.process_scan, "unavailable"); assert.equal(unavailable.safe_to_apply, false);
    assert.equal(previewLegacyProjectTrace(f.data, [f.project], () => ({ status: "observed" })).process_scan, "unavailable");
    symlinkSync(f.db, join(f.trace, "v1", "01.db"));
    assert.throws(() => previewLegacyProjectTrace(f.data, [f.project]), /non-regular file/u);
    const command = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/legacy-project-trace-preflight.ts", `--data-root=${f.data}`, `--project-root=${f.project}`, "--apply"], { encoding: "utf8" });
    assert.notEqual(command.status, 0); assert.match(command.stderr, /Usage/u); assert.equal(existsSync(f.db), true);
  } finally { f.close(); }
});

test("preflight handles absent roots, inaccessible scanners and unsafe catalogs without opening databases", () => {
  const f = fixture();
  try {
    const emptyProject = join(f.root, "empty"), emptyData = join(f.root, "empty-data");
    mkdirSync(emptyProject); mkdirSync(emptyData);
    assert.equal(previewLegacyProjectTrace(emptyData, [emptyProject], () => ({ status: "observed", output: "" })).projects[0]!.status, "missing");
    mkdirSync(join(emptyProject, ".craft_data"));
    assert.equal(previewLegacyProjectTrace(emptyData, [emptyProject], () => ({ status: "observed", output: "" })).projects[0]!.status, "missing");
    mkdirSync(join(emptyProject, ".craft_data", "trace"));
    assert.deepEqual(previewLegacyProjectTrace(emptyData, [emptyProject], () => ({ status: "observed", output: "" })).projects[0]!.shard_files, []);
    mkdirSync(join(emptyData, "db")); mkdirSync(join(emptyData, "db", "craft.db"));
    assert.equal(previewLegacyProjectTrace(emptyData, [emptyProject], () => ({ status: "observed", output: "" })).catalogs[0]!.status, "directory");
    symlinkSync(f.catalog, join(emptyData, "craft.db"));
    assert.throws(() => previewLegacyProjectTrace(emptyData, [emptyProject]), /Catalog path is unsafe/u);
    const unavailable = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/legacy-project-trace-preflight.ts", `--data-root=${f.data}`, `--project-root=${f.project}`],
      { encoding: "utf8", env: { ...process.env, PATH: "" } });
    assert.equal(unavailable.status, 0); assert.equal(JSON.parse(unavailable.stdout).process_scan, "unavailable");
  } finally { f.close(); }
});

test("preflight rejects linked project data and oversized shard inventories", () => {
  const f = fixture();
  try {
    const linkedProject = join(f.root, "linked-project"); mkdirSync(linkedProject);
    symlinkSync(join(f.project, ".craft_data"), join(linkedProject, ".craft_data"));
    assert.throws(() => previewLegacyProjectTrace(f.data, [linkedProject]), /regular directories/u);
    for (let index = 0; index < 1001; index++) writeFileSync(join(f.trace, "v1", `extra-${index}`), "");
    assert.throws(() => previewLegacyProjectTrace(f.data, [f.project]), /exceeds its bound/u);
  } finally { f.close(); }
});

test("preflight detects a live process holding a synthetic Trace file", async () => {
  const f = fixture();
  const child = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); process.stdout.write('ready\\n'); setInterval(()=>{}, 1000)", f.db], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await once(child.stdout!, "data");
    const result = previewLegacyProjectTrace(f.data, [f.project]);
    assert.equal(result.process_scan, "observed");
    assert(result.holders.some(item => item.pid === child.pid && item.paths.includes(f.db)));
    assert.equal(result.safe_to_apply, false);
  } finally { child.kill(); await once(child, "exit"); f.close(); }
});
