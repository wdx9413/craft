import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { STORAGE_OWNERS, ownedCatalogFile } from "../core/infrastructure/owned-catalog.ts";

type OpenFileResult = { status: "observed" | "unavailable"; output?: string };
type Holder = { pid: number; command: string; paths: string[] };

function directory(path: string): "directory" | "missing" {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "missing";
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Preflight requires regular directories");
  return "directory";
}

function openFiles(): OpenFileResult {
  const result = spawnSync("lsof", ["-nP", "-Fpcn"], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0 || result.stderr) return { status: "unavailable" };
  return { status: "observed", output: result.stdout };
}

function holders(output: string, traceRoots: string[], catalogs: string[]): Holder[] {
  const found = new Map<number, { command: string; paths: Set<string> }>();
  let pid: number | undefined, command = "";
  for (const line of output.split("\n")) {
    if (/^p[1-9]\d*$/u.test(line)) { pid = Number(line.slice(1)); command = ""; continue; }
    if (line.startsWith("c")) { command = line.slice(1); continue; }
    if (!line.startsWith("n/") || pid === undefined || !Number.isSafeInteger(pid)) continue;
    const path = line.slice(1).replace(/ \(deleted\)$/u, "");
    if (!traceRoots.some(root => path === root || path.startsWith(`${root}${sep}`))
      && !catalogs.some(file => path === file || path === `${file}-wal` || path === `${file}-shm`)) continue;
    const current = found.get(pid) ?? { command, paths: new Set<string>() };
    current.paths.add(path); found.set(pid, current);
  }
  return [...found].map(([pid, value]) => ({ pid, command: value.command, paths: [...value.paths].sort() })).sort((a, b) => a.pid - b.pid);
}

/** Read path and process metadata only; this does not acquire a maintenance fence. */
export function previewLegacyProjectTrace(dataRoot: string, projectRoots: readonly string[], scan = openFiles) {
  if (!isAbsolute(dataRoot) || !projectRoots.length || projectRoots.length > 100 || projectRoots.some(root => !isAbsolute(root)))
    throw new Error("Absolute data root and 1 to 100 absolute project roots are required");
  const data = realpathSync(dataRoot);
  directory(data);
  const projects = projectRoots.map(root => {
    const canonical = realpathSync(root), projectData = join(canonical, ".craft_data"), trace = join(projectData, "trace");
    directory(canonical);
    const dataStatus = directory(projectData);
    const traceStatus = dataStatus === "missing" ? "missing" : directory(trace);
    const shardDir = join(trace, "v1"), shardStatus = traceStatus === "missing" ? "missing" : directory(shardDir);
    const entries = shardStatus === "directory" ? readdirSync(shardDir).sort() : [];
    if (entries.length > 1000) throw new Error("Trace shard inventory exceeds its bound");
    for (const name of entries) {
      const stat = lstatSync(join(shardDir, name));
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Trace shard inventory contains a non-regular file");
    }
    return { project_root: canonical, trace_root: trace, status: traceStatus, shard_files: entries };
  });
  if (new Set(projects.map(project => project.project_root)).size !== projects.length) throw new Error("Duplicate project root");
  const catalogCandidates = [join(data, "db", "craft.db"), join(data, "craft.db"), ...STORAGE_OWNERS.map(owner => ownedCatalogFile(data, owner))];
  const catalogs = catalogCandidates.flatMap(file => {
    const parent = relative(data, file).split(sep).slice(0, -1);
    let current = data;
    for (const part of parent) { current = join(current, part); if (directory(current) === "missing") return []; }
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [];
    if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) throw new Error("Catalog path is unsafe");
    return [{ path: file, status: stat.isFile() ? "file" : "directory" }];
  });
  const traceRoots = projects.flatMap((project, index) => [project.trace_root, join(resolve(projectRoots[index]!), ".craft_data", "trace")]);
  const catalogPaths = catalogs.flatMap(catalog => [catalog.path, join(resolve(dataRoot), relative(data, catalog.path))]);
  const scanResult = scan();
  const scanStatus = scanResult.status === "observed" && typeof scanResult.output === "string" ? "observed" : "unavailable";
  return { mode: "preflight", safe_to_apply: false, apply_available: false, projects, catalogs,
    process_scan: scanStatus, holders: scanStatus === "observed" ? holders(scanResult.output!, traceRoots, catalogPaths) : [],
    limitation: "Process observations are not an offline fence; old Hosts may restart or be invisible to this user." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), data = args.filter(arg => arg.startsWith("--data-root=")), projects = args.filter(arg => arg.startsWith("--project-root="));
  if (data.length !== 1 || !projects.length || args.length !== data.length + projects.length)
    throw new Error("Usage: legacy-project-trace-preflight.ts --data-root=<absolute-path> --project-root=<absolute-path> [--project-root=<absolute-path> ...]");
  process.stdout.write(`${JSON.stringify(previewLegacyProjectTrace(data[0]!.slice(12), projects.map(arg => arg.slice(15))))}\n`);
}
