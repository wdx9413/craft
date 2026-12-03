import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import childProcess from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { realpathSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { inspectProjectGit } from "../core/application/project-git-lifecycle.ts";
import { checkProjectLifecycle } from "../core/application/project-lifecycle.ts";

function reasonOf(result: ReturnType<typeof inspectProjectGit>): string | undefined { return "reason" in result ? result.reason : undefined; }

test("linked worktree registration is detected and lost metadata is retryable", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-worktree-check-"));
  const repository = join(root, "repo"), worktree = join(root, "worktree");
  await mkdir(repository);
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
  git("-C", repository, "init");
  git("-C", repository, "-c", "user.name=Test", "-c", "user.email=unit-test", "commit", "--allow-empty", "-m", "initial");
  git("-C", repository, "worktree", "add", "-b", "other", worktree);
  const canonical = realpathSync(worktree);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    assert.equal(inspectProjectGit(store, "project:worktree", canonical).status, "available");
    assert.equal(store.get("project_git_observation", "project:worktree").kind, "linked_worktree");
    store.create("scope_alias", "worktree", { status: "active", alias_kind: "path", alias: canonical, scope: { kind: "project", id: "project:worktree" } });
    const marker = join(canonical, ".git");
    const contents = await readFile(marker, "utf8");
    await rm(marker);
    const missing = inspectProjectGit(store, "project:worktree", canonical);
    assert.equal(missing.status, "unavailable");
    assert.equal(reasonOf(missing), "git_metadata_missing");
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(store.get("project_lifecycle", "project:worktree").status, "unavailable");
    assert.equal(store.get("project_lifecycle", "project:worktree").reason, "git_metadata_missing");
    assert.equal(store.get("project_lifecycle", "project:worktree").next_retry_at, "2030-01-01T00:00:01.000Z");
    await writeFile(marker, contents);
    assert.equal(inspectProjectGit(store, "project:worktree", canonical).status, "available");
    await writeFile(marker, `${contents}\nchanged`);
    const changed = inspectProjectGit(store, "project:worktree", canonical);
    assert.equal(changed.status, "identity_review");
    assert.equal(reasonOf(changed), "git_identity_changed");
    checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 10);
    assert.equal(store.get("project_lifecycle", "project:worktree").status, "identity_review");
    assert.equal(store.get("project_lifecycle", "project:worktree").reason, "git_identity_changed");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("unknown ordinary directories do not require Git and Git executable failure is retryable", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-worktree-normal-"));
  const directory = join(root, "ordinary"), repository = join(root, "repo");
  await mkdir(directory); await mkdir(repository);
  execFileSync("git", ["-C", repository, "init"], { stdio: "ignore" });
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalPath = process.env.PATH;
  try {
    const unknown = inspectProjectGit(store, "plain", realpathSync(directory));
    assert.equal(unknown.status, "unknown");
    assert.equal(store.find("project_git_observation", "plain"), null);
    process.env.PATH = "";
    const unavailable = inspectProjectGit(store, "repo", realpathSync(repository));
    assert.equal(unavailable.status, "unavailable");
    assert.equal(reasonOf(unavailable), "git_probe_unavailable");
    assert.equal(store.find("project_git_observation", "repo"), null);
  } finally { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("an unregistered directory pointing at another repository requires identity review", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-unregistered-worktree-"));
  const repository = join(root, "repo"), foreign = join(root, "foreign");
  await mkdir(repository); await mkdir(foreign);
  execFileSync("git", ["-C", repository, "init"], { stdio: "ignore" });
  await writeFile(join(foreign, ".git"), `gitdir: ${realpathSync(join(repository, ".git"))}\n`);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "foreign", { status: "active", alias_kind: "path", alias: foreign, scope: { kind: "project", id: "foreign" } });
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(result.unresolved_count, 1);
    assert.equal(store.get("project_lifecycle", "foreign").status, "identity_review");
    assert.equal(store.get("project_lifecycle", "foreign").reason, "worktree_unregistered");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("unsafe Git metadata is isolated without changing the project directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-git-metadata-"));
  const project = join(root, "project"), outside = join(root, "outside");
  await mkdir(project); await mkdir(outside);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const canonical = realpathSync(project), marker = join(project, ".git");
    await symlink(outside, marker);
    assert.equal(reasonOf(inspectProjectGit(store, "project", canonical)), "git_metadata_unavailable");
    await rm(marker); await writeFile(marker, "x".repeat(8193));
    assert.equal(reasonOf(inspectProjectGit(store, "project", canonical)), "git_metadata_unavailable");
    assert.equal(store.find("project_git_observation", "project"), null);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("Git worktree list and metadata changes cannot silently change identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-git-list-"));
  const project = join(root, "project"); await mkdir(project);
  const marker = join(project, ".git"); await writeFile(marker, "gitdir: dummy\n");
  const canonical = realpathSync(project), parent = realpathSync(root);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const original = childProcess.execFileSync;
  try {
    childProcess.execFileSync = (() => "worktree /missing-project\0") as unknown as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    assert.equal(reasonOf(inspectProjectGit(store, "project", canonical)), "worktree_unregistered");
    childProcess.execFileSync = (() => `worktree ${canonical}\0`) as unknown as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    assert.equal(inspectProjectGit(store, "project", canonical).status, "available");
    childProcess.execFileSync = (() => `worktree ${parent}\0worktree ${canonical}\0`) as unknown as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    assert.equal(reasonOf(inspectProjectGit(store, "project", canonical)), "git_identity_changed");
    childProcess.execFileSync = (() => { writeFileSync(marker, "gitdir: changed\n"); return `worktree ${canonical}\0`; }) as unknown as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    const during = inspectProjectGit(store, "new-project", canonical);
    assert.equal(during.status, "unavailable");
    assert.equal(reasonOf(during), "git_metadata_changed_during_probe");
  } finally { childProcess.execFileSync = original; syncBuiltinESMExports(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test("a replaced Git directory is treated as an identity conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-git-directory-"));
  const project = join(root, "project"); await mkdir(project); await mkdir(join(project, ".git"));
  const canonical = realpathSync(project), store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const original = childProcess.execFileSync;
  try {
    childProcess.execFileSync = (() => `worktree ${canonical}\0`) as unknown as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    assert.equal(inspectProjectGit(store, "project", canonical).status, "available");
    await rename(join(project, ".git"), join(project, ".git-previous")); await mkdir(join(project, ".git"));
    assert.equal(reasonOf(inspectProjectGit(store, "project", canonical)), "git_identity_changed");
  } finally { childProcess.execFileSync = original; syncBuiltinESMExports(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test("Git metadata races during file read and after the Git probe stay unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-git-read-race-"));
  const project = join(root, "project"), outside = join(root, "outside");
  await mkdir(project); await mkdir(outside);
  const marker = join(project, ".git"); await writeFile(marker, "gitdir: dummy\n");
  const canonical = realpathSync(project), store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalRead = fs.readFileSync, originalGit = childProcess.execFileSync;
  try {
    fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
      const result = (originalRead as (...values: unknown[]) => unknown)(path, ...args);
      if (typeof path === "number") writeFileSync(marker, "gitdir: changed during read\n");
      return result;
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    assert.equal(reasonOf(inspectProjectGit(store, "race-read", canonical)), "git_metadata_unavailable");
    fs.readFileSync = originalRead;
    childProcess.execFileSync = (() => {
      fs.unlinkSync(marker); fs.symlinkSync(outside, marker);
      return `worktree ${canonical}\0`;
    }) as unknown as typeof childProcess.execFileSync;
    syncBuiltinESMExports();
    assert.equal(reasonOf(inspectProjectGit(store, "race-probe", canonical)), "git_metadata_unavailable");
    assert.equal(store.find("project_git_observation", "race-read"), null);
    assert.equal(store.find("project_git_observation", "race-probe"), null);
  } finally {
    fs.readFileSync = originalRead; childProcess.execFileSync = originalGit; syncBuiltinESMExports();
    store.close(); await rm(root, { recursive: true, force: true });
  }
});
