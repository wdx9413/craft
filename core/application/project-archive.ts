import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CraftStore, JsonObject } from "../infrastructure/store.ts";
import { STORAGE_OWNERS } from "../infrastructure/owned-catalog.ts";
import { projectOwnerInventory } from "./project-owner-inventory.ts";
import { assertProjectInstance } from "../project-instance-identity.ts";

type ArchiveRow = { owner: string; kind: string; id: string; version: number; created_at: string; updated_at: string; payload_digest: string; payload_json: string };
type ProjectCatalogSnapshotRow = { kind: string; id: string; version: number; created_at: string; updated_at: string; payload_json: string; payload_digest: string };
const PAGE_SIZE = 10;
const MAX_PAGE_BYTES = 10 * 1024 * 1024;

function sha256(value: string | Buffer): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function safeDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Project archive path is unsafe");
}

type FileEntry = { path: string; size: number; digest: string };
type ArchiveManifest = Record<string, unknown> & { project_id: string; archive_status: string; records_digest: string; project_root_fingerprint: string; central_files: Array<FileEntry & { root: string }> };
function copyCentralTree(source: string, target: string, relative = ""): FileEntry[] {
  let stat;
  try { stat = lstatSync(source); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { mkdirSync(target, { recursive: true, mode: 0o700 }); return []; } throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Central Trace source is unsafe");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const files: FileEntry[] = [];
  for (const name of readdirSync(source).sort()) {
    if (!name || name.includes("/") || name.includes("\\")) throw new Error("Central Trace entry name is invalid");
    const from = join(source, name), to = join(target, name), rel = relative ? `${relative}/${name}` : name;
    const entry = lstatSync(from);
    if (entry.isSymbolicLink()) throw new Error("Central Trace source contains a symbolic link");
    if (entry.isDirectory()) files.push(...copyCentralTree(from, to, rel));
    else if (entry.isFile()) {
      const content = readFileSync(from); writeFileSync(to, content, { flag: "wx", mode: 0o600 });
      files.push({ path: rel, size: content.byteLength, digest: sha256(content) });
    } else throw new Error("Central Trace source contains an unsupported filesystem entry");
  }
  return files;
}

function inspectTree(root: string, relative = ""): FileEntry[] {
  const stat = lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Project archive contains an unsafe path");
  const files: FileEntry[] = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name), rel = relative ? `${relative}/${name}` : name, item = lstatSync(path);
    if (item.isSymbolicLink()) throw new Error("Project archive contains a symbolic link");
    if (item.isDirectory()) files.push(...inspectTree(path, rel));
    else if (item.isFile()) { const data = readFileSync(path); files.push({ path: rel, size: data.byteLength, digest: sha256(data) }); }
    else throw new Error("Project archive contains an unsupported filesystem entry");
  }
  return files;
}

/** Build a verified central catalog and Trace snapshot before an explicit lifecycle transition. */
function createProjectArchiveFenced(projectId: string, projectRoot: string, archiveRoot: string, ownerStores: ReadonlyMap<string, CraftStore>): JsonObject {
  if (!/^project:[a-f0-9]{64}$/u.test(projectId)) throw new Error("Project archive requires a canonical project identity");
  const projectDigest = projectId.slice("project:".length);
  const rootStat = lstatSync(projectRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Project archive requires a verified regular project root");
  const canonicalRoot = realpathSync(projectRoot);
  if (canonicalRoot !== projectRoot) throw new Error("Project archive root must be canonical");
  const rootIdentity = statSync(canonicalRoot, { bigint: true });
  const projectRootFingerprint = `${rootIdentity.dev}:${rootIdentity.ino}:${rootIdentity.birthtimeNs}`;
  safeDirectory(archiveRoot);
  const archiveDirectory = join(archiveRoot, "project-archives"); safeDirectory(archiveDirectory);
  const directory = join(archiveDirectory, projectDigest);
  if (existsSync(directory)) {
    const current = verifyProjectArchive(projectId, archiveRoot);
    if (current.status === "verified_catalog_snapshot") return { ...current, idempotent: true };
    throw new Error("Project archive already exists but failed verification");
  }
  mkdirSync(directory, { mode: 0o700 });
  const temporary = join(directory, "records.jsonl.tmp"), recordsPath = join(directory, "records.jsonl");
  const ownerDigests: Record<string, string> = {};
  const ownerCounts: Record<string, number> = {};
  try {
    for (const owner of STORAGE_OWNERS) {
      const store = ownerStores.get(owner);
      if (!store) throw new Error(`Project archive owner unavailable: ${owner}`);
      let cursor: string | undefined, count = 0, bytes = 0;
      const hash = createHash("sha256");
      do {
        const page = projectOwnerInventory(store, owner, projectId, { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}), include_payload: true });
        if (page.status !== "observed" || page.unknown_count !== 0) throw new Error(`Project archive inventory incomplete: ${owner}`);
        const rows = page.records as Array<{ kind: string; id: string; version: number; created_at: string; updated_at: string; metadata_bytes: number; payload_digest: string; payload_json?: string }>;
        const pageBytes = rows.reduce((total, row) => total + row.metadata_bytes, 0);
        if (pageBytes > MAX_PAGE_BYTES || rows.some(row => typeof row.payload_json !== "string")) throw new Error(`Project archive page exceeds the verification bound: ${owner}`);
        for (const row of rows) {
          const line = `${JSON.stringify({ owner, kind: row.kind, id: row.id, version: row.version, created_at: row.created_at, updated_at: row.updated_at,
            payload_digest: row.payload_digest, payload_json: row.payload_json! } satisfies ArchiveRow)}\n`;
          appendFileSync(temporary, line, { mode: 0o600 }); hash.update(line); count++; bytes += Buffer.byteLength(line);
        }
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      if (owner === "context") {
        const identity = store.find("project_identity", projectId, undefined, false);
        const scope = identity?.canonical_scope as JsonObject | undefined;
        if (!identity || identity.id !== projectId || scope?.kind !== "project" || scope.id !== projectId
          || identity.local_path_alias !== canonicalRoot) throw new Error("Project archive root does not match its registered identity");
      }
      ownerDigests[owner] = `sha256:${hash.digest("hex")}`; ownerCounts[owner] = count;
      if (bytes > MAX_PAGE_BYTES && count <= PAGE_SIZE) throw new Error(`Project archive owner payload exceeds its safe bound: ${owner}`);
    }
    const serialized = readFileSync(temporary);
    const centralFiles = copyCentralTree(join(archiveRoot, "project", projectDigest), join(directory, "central-project"));
    const fileInventory = centralFiles.map(file => ({ ...file, root: "central-project" }))
      .sort((a, b) => `${a.root}/${a.path}`.localeCompare(`${b.root}/${b.path}`));
    const manifest = { schema: "craft.project-catalog-snapshot.v2", project_id: projectId, archive_scope: "central_owner_catalog_and_trace_data_only",
      archive_status: "snapshot_ready", archive_ready: false, active_indexes_removed: false, recoverable: false, records_digest: sha256(serialized),
      project_root_fingerprint: projectRootFingerprint,
      owner_digests: ownerDigests, owner_record_counts: ownerCounts, record_count: Object.values(ownerCounts).reduce((a, b) => a + b, 0),
      central_files: fileInventory, created_at: new Date().toISOString(), content_verified: true };
    if (sha256(readFileSync(temporary)) !== manifest.records_digest) throw new Error("Project archive readback digest mismatch");
    renameSync(temporary, recordsPath);
    const manifestTemp = join(directory, "manifest.json.tmp"), manifestPath = join(directory, "manifest.json");
    writeFileSync(manifestTemp, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
    if (JSON.stringify(JSON.parse(readFileSync(manifestTemp, "utf8"))) !== JSON.stringify(manifest)) throw new Error("Project archive manifest readback mismatch");
    renameSync(manifestTemp, manifestPath);
    return { status: "verified_catalog_snapshot", ...manifest, central_file_count: fileInventory.length, archive_path: directory };
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}

/** Lifecycle authority must wrap the full inventory and file-copy operation in its project writer fence. */
export function createProjectArchive(projectId: string, projectRoot: string, archiveRoot: string, ownerStores: ReadonlyMap<string, CraftStore>,
  withProjectFence: <T>(operation: () => T) => T): JsonObject {
  if (typeof withProjectFence !== "function") throw new Error("Project archive requires a verified writer fence");
  return withProjectFence(() => createProjectArchiveFenced(projectId, projectRoot, archiveRoot, ownerStores));
}

export function verifyProjectArchive(projectId: string, archiveRoot: string): JsonObject {
  try {
    if (!/^project:[a-f0-9]{64}$/u.test(projectId)) return { status: "invalid", reason: "project_identity_invalid" };
  const directory = join(archiveRoot, "project-archives", projectId.slice("project:".length));
    const manifestPath = join(directory, "manifest.json"), recordsPath = join(directory, "records.jsonl");
    for (const path of [directory, manifestPath, recordsPath]) {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || (path === directory ? !stat.isDirectory() : !stat.isFile())) return { status: "invalid", reason: "archive_path_invalid" };
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    if (manifest.schema !== "craft.project-catalog-snapshot.v2" || manifest.project_id !== projectId
      || !["snapshot_ready", "archiving", "archived", "restoring", "restored"].includes(String(manifest.archive_status))
      || typeof manifest.project_root_fingerprint !== "string" || !/^\d+:\d+:\d+$/u.test(manifest.project_root_fingerprint)
      || (manifest.archive_status === "archived" && (manifest.archive_ready !== true || manifest.active_indexes_removed !== true || manifest.recoverable !== true))) {
      return { status: "invalid", reason: "manifest_identity_mismatch" };
    }
    const content = readFileSync(recordsPath);
    const actual = sha256(content);
    if (actual !== manifest.records_digest) return { status: "invalid", reason: "records_digest_mismatch" };
    const counts: Record<string, number> = {}, hashes = new Map<string, ReturnType<typeof createHash>>();
    for (const owner of STORAGE_OWNERS) { counts[owner] = 0; hashes.set(owner, createHash("sha256")); }
    const lines = content.toString("utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const line of lines) {
      const row = JSON.parse(line) as Partial<ArchiveRow>;
      if (typeof row.owner !== "string" || !hashes.has(row.owner) || typeof row.kind !== "string" || typeof row.id !== "string"
        || !Number.isSafeInteger(row.version) || typeof row.created_at !== "string" || typeof row.updated_at !== "string"
        || typeof row.payload_digest !== "string" || typeof row.payload_json !== "string") return { status: "invalid", reason: "archive_record_invalid" };
      try { const payload: unknown = JSON.parse(row.payload_json); if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { status: "invalid", reason: "archive_record_invalid" }; }
      catch { return { status: "invalid", reason: "archive_record_invalid" }; }
      if (sha256(row.payload_json) !== row.payload_digest) return { status: "invalid", reason: "archive_payload_digest_mismatch" };
      hashes.get(row.owner)!.update(`${line}\n`); counts[row.owner] = counts[row.owner]! + 1;
    }
    const ownerDigests = Object.fromEntries([...hashes].map(([owner, hash]) => [owner, `sha256:${hash.digest("hex")}`]));
    if (JSON.stringify(counts) !== JSON.stringify(manifest.owner_record_counts) || JSON.stringify(ownerDigests) !== JSON.stringify(manifest.owner_digests)
      || Object.values(counts).reduce((a, b) => a + b, 0) !== manifest.record_count) return { status: "invalid", reason: "owner_manifest_mismatch" };
    const expectedFiles = manifest.central_files;
    if (!Array.isArray(expectedFiles)) return { status: "invalid", reason: "file_inventory_missing" };
    const archivedCentral = join(directory, "central-project");
    const transitionBackup = join(directory, "central-project.snapshot");
    const restoredCentral = join(archiveRoot, "project", projectId.slice("project:".length));
    const centralPath = manifest.archive_status === "restoring" && existsSync(restoredCentral) ? restoredCentral
      : existsSync(archivedCentral) ? archivedCentral
        : manifest.archive_status === "archiving" && existsSync(transitionBackup) ? transitionBackup : archivedCentral;
    const actualFiles = inspectTree(centralPath).map(file => ({ ...file, root: "central-project" }))
      .sort((a, b) => `${a.root}/${a.path}`.localeCompare(`${b.root}/${b.path}`));
    if (JSON.stringify(expectedFiles) !== JSON.stringify(actualFiles)) return { status: "invalid", reason: "project_file_inventory_mismatch" };
    return { status: manifest.archive_status === "archived" || manifest.archive_status === "restored" ? String(manifest.archive_status) : "verified_catalog_snapshot",
      project_id: projectId, archive_status: manifest.archive_status, archive_ready: manifest.archive_ready, active_indexes_removed: manifest.active_indexes_removed,
      recoverable: manifest.recoverable, records_digest: actual, record_count: manifest.record_count, owner_record_counts: manifest.owner_record_counts,
      central_file_count: actualFiles.length, archive_path: directory };
  } catch { return { status: "unavailable", reason: "archive_unavailable" }; }
}

function manifestAt(projectId: string, archiveRoot: string): { directory: string; manifest: ArchiveManifest } {
  const checked = verifyProjectArchive(projectId, archiveRoot);
  if (!["verified_catalog_snapshot", "archived", "restored"].includes(String(checked.status))) {
    throw new Error("Project archive verification failed");
  }
  const directory = join(archiveRoot, "project-archives", projectId.slice("project:".length));
  return { directory, manifest: JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as ArchiveManifest };
}

function writeManifest(directory: string, manifest: ArchiveManifest): void {
  const path = join(directory, "manifest." + randomUUID() + ".tmp");
  writeFileSync(path, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
  const readback = JSON.parse(readFileSync(path, "utf8")) as ArchiveManifest;
  if (JSON.stringify(readback) !== JSON.stringify(manifest)) { rmSync(path, { force: true }); throw new Error("Project archive manifest readback mismatch"); }
  renameSync(path, join(directory, "manifest.json"));
}

function archiveRows(directory: string): Map<string, ProjectCatalogSnapshotRow[]> {
  const result = new Map<string, ProjectCatalogSnapshotRow[]>(STORAGE_OWNERS.map(owner => [owner, []]));
  for (const line of readFileSync(join(directory, "records.jsonl"), "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as ArchiveRow;
    if (!result.has(row.owner)) throw new Error("Project archive owner record is invalid");
    result.get(row.owner)!.push({ kind: row.kind, id: row.id, version: row.version, created_at: row.created_at, updated_at: row.updated_at,
      payload_json: row.payload_json, payload_digest: row.payload_digest });
  }
  return result;
}

function archivedProjectRoot(projectId: string, records: Map<string, ProjectCatalogSnapshotRow[]>, fingerprint: string): string {
  const identity = records.get("context")?.find(row => row.kind === "project_identity" && row.id === projectId);
  if (!identity) throw new Error("Project archive does not contain the canonical project identity");
  const payload = JSON.parse(identity.payload_json) as Record<string, unknown>;
  const root = payload.local_path_alias;
  if (typeof root !== "string") throw new Error("Project archive does not contain a restorable project root identity");
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(root) !== root) throw new Error("Original project root is unavailable or unsafe");
  const current = statSync(root, { bigint: true });
  if (`${current.dev}:${current.ino}:${current.birthtimeNs}` !== fingerprint) throw new Error("Original project instance changed after archive");
  assertProjectInstance(root, projectId, payload);
  return root;
}

export function projectArchiveRestoreRoot(projectId: string, archiveRoot: string): string {
  const { manifest, directory } = manifestAt(projectId, archiveRoot);
  if (manifest.archive_status !== "archived" && manifest.archive_status !== "restoring" && manifest.archive_status !== "restored") throw new Error("Project archive is not in a restorable state");
  return archivedProjectRoot(projectId, archiveRows(directory), String(manifest.project_root_fingerprint));
}

function expectedCentralFiles(manifest: ArchiveManifest): Array<FileEntry & { root: string }> {
  return [...manifest.central_files].sort((a, b) => (a.root + "/" + a.path).localeCompare(b.root + "/" + b.path));
}

function assertCentralTreeMatches(root: string, expected: Array<FileEntry & { root: string }>): void {
  const actual = inspectTree(root).map(file => ({ ...file, root: "central-project" }))
    .sort((a, b) => (a.root + "/" + a.path).localeCompare(b.root + "/" + b.path));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Central Trace readback differs from the verified archive");
}

/** Retire only central owner catalogs and the central Trace partition after snapshot verification. */
export function retireProjectArchive(projectId: string, archiveRoot: string, ownerStores: ReadonlyMap<string, CraftStore>): JsonObject {
  const { directory, manifest } = manifestAt(projectId, archiveRoot);
  if (manifest.archive_status === "archived") return { status: "archived", idempotent: true, active_indexes_removed: true, recoverable: true };
  const records = archiveRows(directory);
  manifest.archive_status = "archiving"; writeManifest(directory, manifest);
  for (const owner of STORAGE_OWNERS) {
    const store = ownerStores.get(owner) as (CraftStore & { retireProjectCatalogRecordsForLifecycle?: (id: string, rows: readonly ProjectCatalogSnapshotRow[]) => JsonObject }) | undefined;
    if (!store?.retireProjectCatalogRecordsForLifecycle) throw new Error("Archive lifecycle mutation unavailable: " + owner);
    const rows = records.get(owner)!;
    for (let offset = 0; offset < rows.length; offset += 500) store.retireProjectCatalogRecordsForLifecycle(projectId, rows.slice(offset, offset + 500));
  }
  const digest = projectId.slice("project:".length), source = join(archiveRoot, "project", digest);
  const archivedCentral = join(directory, "central-project"), transitionBackup = join(directory, "central-project.snapshot");
  if (existsSync(source)) {
    assertCentralTreeMatches(source, expectedCentralFiles(manifest));
    if (existsSync(archivedCentral)) {
      assertCentralTreeMatches(archivedCentral, expectedCentralFiles(manifest));
      renameSync(archivedCentral, transitionBackup);
    }
    renameSync(source, archivedCentral);
    if (existsSync(transitionBackup)) rmSync(transitionBackup, { recursive: true, force: false });
  } else if (!existsSync(archivedCentral) && existsSync(transitionBackup)) {
    renameSync(transitionBackup, archivedCentral);
  }
  assertCentralTreeMatches(archivedCentral, expectedCentralFiles(manifest));
  manifest.archive_status = "archived"; manifest.archive_ready = true; manifest.active_indexes_removed = true; manifest.recoverable = true;
  manifest.archived_at = new Date().toISOString(); writeManifest(directory, manifest);
  return { status: "archived", project_id: projectId, active_indexes_removed: true, recoverable: true,
    retired_record_count: Number(manifest.record_count), central_trace_files_removed: manifest.central_files.length, archive_path: directory };
}

/** Restore exact central owner records and Trace files; project-folder contents are never read or changed. */
export function restoreProjectArchive(projectId: string, archiveRoot: string, ownerStores: ReadonlyMap<string, CraftStore>): JsonObject {
  const { directory, manifest } = manifestAt(projectId, archiveRoot);
  if (manifest.archive_status === "restored") return { status: "restored", idempotent: true, active_indexes_restored: true };
  if (manifest.archive_status !== "archived" && manifest.archive_status !== "restoring") throw new Error("Project archive is not in a restorable state");
  const records = archiveRows(directory);
  archivedProjectRoot(projectId, records, manifest.project_root_fingerprint);
  manifest.archive_status = "restoring"; writeManifest(directory, manifest);
  const digest = projectId.slice("project:".length), source = join(directory, "central-project"), target = join(archiveRoot, "project", digest);
  safeDirectory(join(archiveRoot, "project"));
  if (existsSync(target)) assertCentralTreeMatches(target, expectedCentralFiles(manifest));
  else if (existsSync(source)) renameSync(source, target);
  else throw new Error("Central Trace archive data is unavailable");
  assertCentralTreeMatches(target, expectedCentralFiles(manifest));
  if (!existsSync(source)) {
    const staging = join(directory, "central-project.restore." + randomUUID());
    try {
      const copied = copyCentralTree(target, staging);
      const actual = copied.map(file => ({ ...file, root: "central-project" }))
        .sort((a, b) => (a.root + "/" + a.path).localeCompare(b.root + "/" + b.path));
      if (JSON.stringify(actual) !== JSON.stringify(expectedCentralFiles(manifest))) throw new Error("Central Trace restore staging mismatch");
      renameSync(staging, source);
    } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
  }
  assertCentralTreeMatches(source, expectedCentralFiles(manifest));
  for (const owner of STORAGE_OWNERS) {
    const store = ownerStores.get(owner) as (CraftStore & { restoreProjectCatalogRecordsForLifecycle?: (id: string, rows: readonly ProjectCatalogSnapshotRow[]) => JsonObject }) | undefined;
    if (!store?.restoreProjectCatalogRecordsForLifecycle) throw new Error("Archive lifecycle restore unavailable: " + owner);
    const rows = records.get(owner)!;
    for (let offset = 0; offset < rows.length; offset += 500) store.restoreProjectCatalogRecordsForLifecycle(projectId, rows.slice(offset, offset + 500));
  }
  manifest.archive_status = "restored"; manifest.restored_at = new Date().toISOString(); writeManifest(directory, manifest);
  return { status: "restored", project_id: projectId, active_indexes_restored: true, recoverable: true,
    project_root_verified: true, archive_path: directory };
}
