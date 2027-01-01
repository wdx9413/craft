import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

test('version aliases print the product version without creating a user data directory', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'craft-cli-version-'));
  t.after(() => rm(folder, {recursive:true,force:true}));
  const data = join(folder,'new');
  const {existsSync,readFileSync}=await import('node:fs');
  const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  for (const flag of ['version','--version','-v']) {
    const {stdout}=await promisify(execFile)(process.execPath,[join(import.meta.dirname,'../core/cli.ts'),flag],
      {env:{...process.env,CRAFT_DATA_DIR:data},timeout:30000});
    assert.equal(stdout.trim(), version);
    assert.equal(existsSync(data),false);
  }
});

test("CLI executes through a linked installation directory instead of silently exiting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "craft-cli-entry-"));
  try {
    const linked = join(directory, "installed");
    await symlink(resolve(import.meta.dirname, ".."), linked, process.platform === "win32" ? "junction" : "dir");
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [join(linked, "core", "cli.ts"), "--help"], { timeout: 15_000 });
    assert.match(stdout, /Usage:/u);
    assert.doesNotMatch(stderr, /craft: /u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
