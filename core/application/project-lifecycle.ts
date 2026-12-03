import { realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import type { CraftStore, JsonObject } from "../infrastructure/store.ts";
import { projectArchivePreflight } from "./project-archive-preflight.ts";
import { assertProjectInstance } from "../project-instance-identity.ts";
import { inspectProjectGit } from "./project-git-lifecycle.ts";

const REGISTRY_SCAN_LIMIT = 100_000;
const ROOT_PROBE_BUDGET = 64;
const ROOTS_PER_PROJECT_LIMIT = 64;

function registryRoots(store: CraftStore): { roots: Map<string, Set<string>>; complete: boolean } {
  const aliases = store.list("scope_alias", REGISTRY_SCAN_LIMIT + 1, item => item.status === "active"
    && item.alias_kind === "path" && typeof item.alias === "string"
    && (item.scope as JsonObject | undefined)?.kind === "project" && typeof (item.scope as JsonObject).id === "string", false);
  const identities = store.list("project_identity", REGISTRY_SCAN_LIMIT + 1, item => item.status !== "registry_archived"
    && typeof item.id === "string" && typeof item.local_path_alias === "string", false);
  const complete = aliases.length <= REGISTRY_SCAN_LIMIT && identities.length <= REGISTRY_SCAN_LIMIT;
  const roots = new Map<string, Set<string>>();
  for (const alias of aliases.slice(0, REGISTRY_SCAN_LIMIT)) {
    const id = String((alias.scope as JsonObject).id);
    const values = roots.get(id) ?? new Set<string>(); values.add(String(alias.alias)); roots.set(id, values);
  }
  for (const identity of identities.slice(0, REGISTRY_SCAN_LIMIT)) {
    const id = String(identity.id); const values = roots.get(id) ?? new Set<string>();
    values.add(String(identity.local_path_alias)); roots.set(id, values);
  }
  return { roots, complete };
}

function registryMetadata(roots: Map<string, Set<string>>): string {
  return JSON.stringify([...roots.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, values]) => [id, [...values].sort()]));
}

/** Scan registry aliases without modifying the registry or treating missing paths as deleted. */
export function checkProjectLifecycle(store: CraftStore, now: string, limit: number, ownerStores?: ReadonlyMap<string, CraftStore>): JsonObject {
  const registry = registryRoots(store);
  const roots = registry.roots;
  const registryDigest = createHash("sha256").update(registryMetadata(roots)).digest("hex");
  const ids = [...roots.keys()].sort();
  const cursor = store.find("project_lifecycle_scan", "local");
  const oldAfter = typeof cursor?.after_id === "string" ? cursor.after_id : "";
  const registryChanged = typeof cursor?.registry_digest === "string" ? cursor.registry_digest !== registryDigest : Boolean(oldAfter);
  const after = registryChanged ? "" : oldAfter;
  const pending = ids.filter(id => id > after);
  const selected = pending.slice(0, limit);
  const deadline = Date.now() + 1_000;
  const rawRootOwners = new Map<string, Set<string>>();
  for (const [id, values] of roots) for (const root of values) {
    const owners = rawRootOwners.get(root) ?? new Set<string>(); owners.add(id); rawRootOwners.set(root, owners);
  }
  const resolutions = new Map<string, { canonical?: string; fingerprint?: string; reason?: string; status?: "unavailable" | "identity_review" }>();
  const selectedRoots = new Set(selected.flatMap(id => roots.get(id)!.size <= ROOTS_PER_PROJECT_LIMIT ? [...roots.get(id)!] : []));
  let probes = 0;
  for (const root of selectedRoots) {
    if (probes > 0 && probes % 16 === 0 && Date.now() >= deadline) break;
    if (probes >= ROOT_PROBE_BUDGET) break;
    probes++;
    try {
      const canonical = realpathSync(root);
      const info = statSync(canonical, { bigint: true });
      resolutions.set(root, info.isDirectory() ? { canonical, fingerprint: `${info.dev}:${info.ino}:${info.birthtimeNs}` }
        : { reason: "root_not_directory", status: "identity_review" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      resolutions.set(root, { status: "unavailable", reason: code === "ENOENT" || code === "ENOTDIR" ? "path_missing"
        : code === "EACCES" || code === "EPERM" ? "access_denied" : "probe_failed" });
    }
  }
  const rootOwners = new Map<string, Set<string>>();
  for (const id of selected) for (const root of roots.get(id)!) {
    const canonical = resolutions.get(root)?.canonical;
    if (canonical === undefined) continue;
    const owners = rootOwners.get(canonical) ?? new Set<string>(); owners.add(id); rootOwners.set(canonical, owners);
  }
  let processed = 0;
  const observed: JsonObject[] = [];
  const authority = store as CraftStore & { withProjectLifecycleFence?: <T>(id: string, operation: () => T) => T };
  const fenced = <T>(id: string, operation: () => T): T => authority.withProjectLifecycleFence
    ? authority.withProjectLifecycleFence(id, operation) : operation();
  for (const id of selected) {
    if (processed > 0 && Date.now() >= deadline) break;
    const rootNames = [...roots.get(id)!];
    if (rootNames.length <= ROOTS_PER_PROJECT_LIMIT && rootNames.some(root => !resolutions.has(root))) break;
    fenced(id, () => {
    const projectRoots = rootNames.length <= ROOTS_PER_PROJECT_LIMIT ? rootNames.map(root => resolutions.get(root)!) : [];
    const previous = store.find("project_lifecycle", id);
    if (previous?.status === "unavailable" && typeof previous.next_retry_at === "string" && previous.next_retry_at > now) {
      observed.push({ project_id: id, status: previous.status, reason: previous.reason, next_retry_at: previous.next_retry_at });
      return;
    }
    if (previous && !["available", "unavailable", "identity_review"].includes(String(previous.status))) {
      observed.push({ project_id: id, status: previous.status, reason: "managed_by_other_lifecycle_stage" });
      return;
    }
    let status: "available" | "unavailable" | "identity_review" = "available";
    let reason: string | null = null;
    let instanceVerified = false;
    const failed = projectRoots.find(root => root.status !== undefined);
    const canonicalRoots = [...new Set(projectRoots.map(root => root.canonical).filter((root): root is string => root !== undefined))];
    if (rootNames.length > ROOTS_PER_PROJECT_LIMIT) { status = "identity_review"; reason = "too_many_registered_roots"; }
    else if (failed) { status = failed.status!; reason = failed.reason!; }
    else {
      try {
        for (const root of rootNames) {
          const before = resolutions.get(root)!;
          const canonical = realpathSync(root);
          const info = statSync(canonical, { bigint: true });
          if (!info.isDirectory() || canonical !== before.canonical || `${info.dev}:${info.ino}:${info.birthtimeNs}` !== before.fingerprint) {
            status = "identity_review"; reason = "root_changed_during_probe"; break;
          }
        }
      } catch { status = "unavailable"; reason = "root_changed_during_probe"; }
    }
    if (status === "available" && canonicalRoots.length !== 1) { status = "identity_review"; reason = "multiple_registered_roots"; }
    if (status === "available" && (rootOwners.get(canonicalRoots[0]!)!.size > 1 || rootNames.some(root => rawRootOwners.get(root)!.size > 1))) { status = "identity_review"; reason = "root_claimed_by_multiple_projects"; }
    if (status === "available") {
      const canonical = canonicalRoots[0]!;
      const registered = store.find("project_identity", id);
      if (registered && /^project:[0-9a-f]{64}$/u.test(id)) {
        const canonicalId = `project:${createHash("sha256").update(canonical).digest("hex")}`;
        if (canonicalId !== id || canonical !== registered.local_path_alias) { status = "identity_review"; reason = "identity_mismatch"; }
        else {
          try { assertProjectInstance(canonical, id, registered); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "PROJECT_INSTANCE_UNAVAILABLE") { status = "unavailable"; reason = "instance_observation_unavailable"; }
            else { status = "identity_review"; reason = "instance_observation_changed"; }
          }
          instanceVerified = status === "available" && registered.instance_evidence_status === "observed"
            && registered.instance_evidence_strength === "weak" && typeof registered.instance_observation_digest === "string";
        }
      }
      if (status === "available") {
        const git = inspectProjectGit(store, id, canonical);
        if (git.status === "unavailable" || git.status === "identity_review") { status = git.status; reason = git.reason; }
      }
    }
    if (status === "available" && previous && previous.status !== "available") {
      const verifiedTemporaryReturn = previous.status === "unavailable" && instanceVerified
        && previous.archive_status === "not_started" && previous.active_index_removed !== true;
      if (!verifiedTemporaryReturn) { status = "identity_review"; reason = "reappeared_identity_unverified"; }
    }
    if (status !== "available" || previous) {
      const failures = status === "unavailable" ? Number(previous?.consecutive_failures ?? 0) + 1 : 0;
      const next = status === "unavailable" ? new Date(Date.parse(now) + Math.min(300_000, 1_000 * 2 ** Math.min(failures - 1, 9))).toISOString() : null;
      const update = { ...(previous ?? {}), project_id: id, status, reason, observed_at: now, consecutive_failures: failures,
        next_retry_at: next, archive_status: previous?.archive_status ?? "not_started", active_index_removed: previous?.active_index_removed ?? false,
        governance_blocked_reason: status === "available" ? null : "writer_fence_unverified" };
      if (previous) store.updateIfVersion("project_lifecycle", id, Number(previous.version), update);
      else store.create("project_lifecycle", id, update);
      observed.push({ project_id: id, status, reason, next_retry_at: next });
    }
    });
    const item = observed.at(-1);
    if (item?.project_id === id && (item.status === "unavailable" || item.status === "identity_review")) {
      try { item.archive_preflight = projectArchivePreflight(store, id, [...roots.get(id)!], { ownerStores, ownerLimit: 10 }); }
      catch { item.archive_preflight = { archive_ready: false, inventory_complete: false, reason: "preflight_failed" }; }
    }
    processed++;
  }
  const hasMore = pending.length > processed || pending.length > selected.length || selected.some(id => roots.get(id)!.size <= ROOTS_PER_PROJECT_LIMIT && [...roots.get(id)!].some(root => !resolutions.has(root)));
  const { changedDuringScan, registryComplete, scanIncomplete, registryOverflow } = store.transaction(() => {
    const endRegistry = registryRoots(store);
    const changedDuringScan = registryMetadata(roots) !== registryMetadata(endRegistry.roots) || registry.complete !== endRegistry.complete;
    const registryOverflow = !registry.complete || !endRegistry.complete;
    const scanIncomplete = hasMore || registryChanged || changedDuringScan || registryOverflow;
    const registryComplete = !scanIncomplete;
    const scanUpdate = { after_id: hasMore && !changedDuringScan ? (processed > 0 ? selected[processed - 1] : after) : "", last_scan_at: now,
      registry_complete: registryComplete, has_more: scanIncomplete, registry_digest: changedDuringScan ? "" : registryDigest };
    if (cursor) store.updateIfVersion("project_lifecycle_scan", "local", Number(cursor.version), scanUpdate);
    else store.create("project_lifecycle_scan", "local", scanUpdate);
    return { changedDuringScan, registryComplete, scanIncomplete, registryOverflow };
  });
  const unresolved = store.list("project_lifecycle", REGISTRY_SCAN_LIMIT + 1, item => !["available", "archived"].includes(String(item.status)), false);
  const remainingProjectCount = Math.max(0, pending.length - processed);
  const remainingProjectCountLowerBound = registryOverflow || registryChanged || changedDuringScan;
  return { observed, scanned_count: processed, has_more: scanIncomplete, registry_complete: registryComplete, registry_changed: registryChanged || changedDuringScan,
    remaining_project_count: remainingProjectCount, remaining_project_count_lower_bound: remainingProjectCountLowerBound, registry_overflow: registryOverflow,
    unresolved_count: unresolved.length, unresolved_count_is_lower_bound: unresolved.length > REGISTRY_SCAN_LIMIT,
    coverage: "active_project_path_aliases_and_identity_records", archive_started_by_scan: false };
}
