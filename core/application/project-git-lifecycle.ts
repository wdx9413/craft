import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import type { CraftStore, JsonObject } from "../infrastructure/store.ts";

type GitInspection = { status: "unknown" | "available" } | { status: "unavailable" | "identity_review"; reason: string };

function metadata(root: string): { digest: string; file: boolean } | null {
  const path = join(root, ".git");
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new Error("Invalid Git metadata entry");
  const digest = createHash("sha256");
  if (entry.isDirectory()) {
    digest.update(`directory\0${entry.dev}\0${entry.ino}\0${entry.birthtimeNs}`);
    return { digest: `sha256:${digest.digest("hex")}`, file: false };
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || entry.dev !== opened.dev || entry.ino !== opened.ino || opened.size > 8192n) throw new Error("Git metadata changed or is too large");
    digest.update("file\0").update(readFileSync(fd));
    const after = lstatSync(path, { bigint: true });
    if (!after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs)
      throw new Error("Git metadata changed during read");
    return { digest: `sha256:${digest.digest("hex")}`, file: true };
  } finally { closeSync(fd); }
}

/** Probe only registered projects with current or previously observed Git metadata. */
export function inspectProjectGit(store: CraftStore, projectId: string, root: string): GitInspection {
  const previous = store.find("project_git_observation", projectId);
  let current: { digest: string; file: boolean } | null;
  try { current = metadata(root); }
  catch { return { status: "unavailable", reason: "git_metadata_unavailable" }; }
  if (!current) return previous ? { status: "unavailable", reason: "git_metadata_missing" } : { status: "unknown" };
  if (previous && (previous.metadata_digest !== current.digest || previous.metadata_file !== current.file))
    return { status: "identity_review", reason: "git_identity_changed" };
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(environment)) if (/^GIT_/iu.test(key)) delete environment[key];
  Object.assign(environment, { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_OPTIONAL_LOCKS: "0" });
  let entries: string[];
  try {
    const output = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", timeout: 1_000, maxBuffer: 1_048_576, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    entries = output.split("\0").filter(item => item.startsWith("worktree ")).map(item => item.slice("worktree ".length));
  } catch { return { status: "unavailable", reason: "git_probe_unavailable" }; }
  const index = entries.findIndex(entry => {
    try { return realpathSync(entry) === root; } catch { return false; }
  });
  if (index < 0) return { status: "identity_review", reason: "worktree_unregistered" };
  try {
    const after = metadata(root);
    if (!after || after.digest !== current.digest || after.file !== current.file) return { status: "unavailable", reason: "git_metadata_changed_during_probe" };
  } catch { return { status: "unavailable", reason: "git_metadata_unavailable" }; }
  const kind = index === 0 ? "repository" : "linked_worktree";
  if (previous && previous.kind !== kind) return { status: "identity_review", reason: "git_identity_changed" };
  if (!previous) store.create("project_git_observation", projectId, { project_id: projectId, kind, metadata_digest: current.digest, metadata_file: current.file });
  return { status: "available" };
}
