import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CraftStore } from 'craft-common-store-local/store';
import { stableDigest } from "craft-common-base/digest";
import { projectScopeIdForms, scopeFromKey } from "craft-common-base/scope-policy";
import { canonicalCandidatePath, ensureProjectStorageDirectory, existingProjectStorageDirectory, projectStorageDirectory } from 'craft-common-store-local/paths';

export interface ProjectMemoryDirectoryOptions {
  readonly project_root?: string;
  readonly reference_path?: string;
  readonly create?: boolean;
}

/**
 * Resolve project Memory Markdown inside the project's own `.craft_data`.
 * The global data root remains the home for global/user Memory; project scope
 * must be readable next to the project it belongs to.
 */
export function projectMemoryContentDirectory(store: CraftStore, scope: string,
  options: ProjectMemoryDirectoryOptions = {}): string | null {
  let parsed: ReturnType<typeof scopeFromKey>;
  try { parsed = scopeFromKey(scope); } catch { return null; }
  if (parsed.kind !== "project") return null;
  const scopeId = parsed.id.startsWith("project:") ? parsed.id : `project:${parsed.id}`;
  if (!/^project:[A-Za-z0-9_-]{1,96}$/u.test(scopeId)) return null;

  let unavailable = false;
  const scopeIds = projectScopeIdForms(scopeId);
  const aliases = store.list("scope_alias", 10_000, item => {
    const aliasScope = item.scope as Record<string, unknown> | undefined;
    return item.status === "active" && item.alias_kind === "path" && aliasScope?.kind === "project"
      && typeof aliasScope.id === "string" && scopeIds.includes(aliasScope.id);
  })
    .filter(item => typeof item.alias === "string" && isAbsolute(item.alias) && item.alias_digest === stableDigest(item.alias))
    .map(item => { try { return realpathSync(item.alias as string); } catch { unavailable = true; return ""; } })
    .filter(Boolean);
  const identity = store.find("project_identity", scopeId);
  const canonical = identity?.canonical_scope as Record<string, unknown> | undefined;
  if (identity && canonical?.kind === "project" && canonical.id === scopeId
    && identity.identity_digest === stableDigest({ canonical, project_kind: identity.project_kind, remote_digest: identity.remote_digest })
    && typeof identity.local_path_alias === "string" && isAbsolute(identity.local_path_alias)) {
    try { aliases.push(realpathSync(identity.local_path_alias)); } catch { unavailable = true; }
  }
  const roots = [...new Set(aliases)];
  const requested = options.project_root === undefined ? undefined : realpathSync(resolve(options.project_root));
  if (requested && !roots.includes(requested)) throw new Error("Project root is not registered for this Memory scope");
  if (roots.length > 1 || roots.length > 0 && unavailable) throw new Error("Project root is ambiguous for this Memory scope");
  const root = requested ?? roots[0];
  if (!root) return null;
  if (!lstatSync(root).isDirectory()) throw new Error("Project root must be a directory");

  const projectDirectory = projectStorageDirectory(store.paths, root);
  const directory = join(projectDirectory, "memory", "md");
  const legacy = join(root, ".craft_data", "memory", "md");
  const target = options.reference_path === undefined ? undefined : canonicalCandidatePath(options.reference_path);
  if (target) {
    const inside = (base: string) => {
      const part = relative(canonicalCandidatePath(base), target);
      return part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
    };
    if (inside(legacy) && options.create !== true) return legacy;
    if (!inside(directory) && !inside(legacy)) return null;
  }
  if (options.create) ensureProjectStorageDirectory(store.paths, root);
  else existingProjectStorageDirectory(store.paths, root);
  for (const path of [join(projectDirectory, "memory"), directory]) {
    const exists = existsSync(path);
    if (!exists && options.create) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!exists && !options.create) continue;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Project Memory content path must use regular directories");
  }
  return directory;
}

export function bindProjectMemoryContentDirectory(store: CraftStore): void {
  store.contentStore.setProjectMemoryDirectoryResolver((scope, options) => projectMemoryContentDirectory(store, scope, options));
}
