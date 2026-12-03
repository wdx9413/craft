import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { CraftStore } from "../infrastructure/store.ts";
import { STORAGE_OWNERS } from "../infrastructure/owned-catalog.ts";
import { projectOwnerInventory } from "./project-owner-inventory.ts";

type Observation = { status: "readable" | "missing" | "unknown"; reason?: string };
const PROJECT_COMPONENTS = ["knowledge", "memory", "experience", "notes", "context", "evolution", "codebase"] as const;

function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM" ? "access_denied" : code === "ENOENT" ? "path_missing" : "probe_failed";
}

/** Probe one directory without following a symlink or claiming that its contents were verified. */
function directory(path: string): Observation {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { status: "unknown", reason: "symbolic_link" };
    if (!stat.isDirectory()) return { status: "unknown", reason: "not_directory" };
    const handle = opendirSync(path);
    try { handle.readSync(); } finally { handle.closeSync(); }
    return { status: "readable" };
  } catch (error) {
    const code = reason(error);
    return { status: code === "path_missing" ? "missing" : "unknown", reason: code };
  }
}

/** Metadata-only, partial project inventory; never establishes an archive or a write fence. */
export function projectArchivePreflight(store: CraftStore, projectId: string, registeredRoots: readonly string[], options: {
  ownerStores?: ReadonlyMap<string, CraftStore>; ownerCursors?: Readonly<Record<string, string>>; ownerLimit?: number;
} = {}) {
  if (!projectId || !registeredRoots.length) throw new Error("project archive preflight requires a project identity and registered root");
  const resolved = new Set<string>();
  let rootError: string | undefined;
  for (const root of registeredRoots) {
    try { resolved.add(realpathSync(root)); } catch (error) { rootError ??= reason(error); }
  }
  const projectRoot: Observation = rootError ? { status: "unknown", reason: rootError }
    : resolved.size !== 1 ? { status: "unknown", reason: "ambiguous_project_root" } : directory([...resolved][0]!);
  const projectData = projectRoot.status === "readable" ? directory(join([...resolved][0]!, ".craft_data"))
    : { status: "unknown", reason: "project_root_unavailable" } as Observation;
  const localComponents = Object.fromEntries(PROJECT_COMPONENTS.map(component => [component,
    projectData.status === "readable" ? directory(join([...resolved][0]!, ".craft_data", component))
      : projectData.status === "missing" ? { status: "missing", reason: "project_data_directory_missing" }
        : { status: "unknown", reason: "project_data_directory_unavailable" }]));

  const stableId = projectId.startsWith("project:") ? projectId.slice(8) : projectId;
  if (!stableId) throw new Error("project archive preflight requires a nonempty project identity");
  const partition = createHash("sha256").update(stableId).digest("hex");
  let base = "";
  let trace: Observation;
  try { base = realpathSync(store.paths.root); trace = directory(base); }
  catch (error) { trace = { status: "unknown", reason: reason(error) }; }
  for (const part of ["project", partition, "trace", "v1"]) {
    if (trace.status !== "readable") break;
    base = join(base, part); trace = directory(base);
  }
  const ownerCatalogs = options.ownerStores ? {
    status: "partial", inventory_complete: false,
    owners: Object.fromEntries(STORAGE_OWNERS.map(owner => [owner, projectOwnerInventory(options.ownerStores!.get(owner), owner, projectId,
      { cursor: options.ownerCursors?.[owner], limit: options.ownerLimit })])),
  } : { status: "unknown", reason: "project_records_not_inventoried" };
  return {
    schema: "craft.project-archive-preflight.v1", project_id: projectId,
    project_root: projectRoot, project_data: projectData, local_components: localComponents,
    trace_partition: trace, trace_partition_scope: "current_store_exact_project_id_only",
    central_owner_catalogs: ownerCatalogs,
    coverage: options.ownerStores ? "directory_enumeration_and_central_catalog_page" : "directory_enumeration_only",
    content_verified: false, inventory_complete: false,
    archive_ready: false, archive_created_by_preflight: false, active_index_removed_by_preflight: false,
    blocked_reasons: ["writer_fence_unverified", "legacy_writers_unverified", "central_catalogs_incomplete", "project_identity_unverified", "archive_not_created"],
  };
}
