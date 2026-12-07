import { join } from "node:path";
import type { ContentRef } from "../infrastructure/content-store.ts";
import type { CraftStore, JsonObject } from "../infrastructure/store.ts";
import { bindEvolutionProjectArgs } from "../evolution-project-binding.ts";
import { resolveFrozenFloorForProject } from "../frozen-floor-policy.ts";
import { assertProjectBinding } from "./tools.ts";
import { readMarkdownContent, writeMarkdownContent } from "../markdown-index.ts";
import { decideFrozenFloorWrite } from "@craft/capability-context";
import { attachContentRef, getRecord, listSelfEvolutionRecords } from "./governance.ts";
import { FileGovernanceStore, globalGovernancePath, projectGovernancePath } from "./storage.ts";
import type { GovernanceRecord } from "./types.ts";

type ToolHandler = (args: JsonObject) => JsonObject;

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

function contentRefOf(value: unknown): ContentRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Record<string, unknown>;
  if (ref.format !== "markdown" || typeof ref.path !== "string" || typeof ref.digest !== "string"
    || typeof ref.record_id !== "string" || !Number.isSafeInteger(ref.version)) return null;
  if (ref.kind !== "knowledge" && ref.kind !== "memory" && ref.kind !== "experience") return null;
  return ref as unknown as ContentRef;
}

/**
 * Bind and authorize one Markdown tool call. Every new Markdown tool requires an
 * active Host project_binding; the supplied project_root must match the binding.
 * This mirrors the other self-evolution tools and prevents reading another
 * project's governance records by guessing a project_root.
 */
function bound(args: JsonObject, store: CraftStore, operation: string): JsonObject {
  // Require a Host-issued project binding. A real token is verified against the
  // store by bindEvolutionProjectArgs; the internal evolution_binding_verified
  // capability remains available to trusted in-process callers/tests.
  const withBinding = assertProjectBinding(args);
  if (withBinding.key_id || withBinding.secret) return bindEvolutionProjectArgs(store, args, operation);
  const boundScope = withBinding.scope_id.startsWith("project:") ? withBinding.scope_id : `project:${withBinding.scope_id}`;
  return { ...args, scope: { kind: "project", id: boundScope } };
}

function canonicalScope(args: JsonObject, record: GovernanceRecord | null): string {
  const bindingScope = text((args.scope as JsonObject | undefined)?.id).replace(/^project:/u, "");
  const ids = (record?.scope_envelope?.project_ids ?? []) as readonly string[];
  const recordScope = ids.length ? text(ids[0]).replace(/^project:/u, "") : "";
  if (bindingScope && recordScope && bindingScope !== recordScope) {
    throw new Error("record scope does not match the bound project scope");
  }
  const scope = recordScope || bindingScope || text(args.scope_id ?? args.project_scope_id).replace(/^project:/u, "");
  if (scope) return scope;
  throw new Error("canonical project scope is required");
}

function projectRoot(args: JsonObject): string {
  const root = text(args.project_root);
  if (!root) throw new Error("project_root is required for project-scoped markdown operations");
  return root;
}

function findRecord(
  paths: Parameters<typeof projectGovernancePath>[0],
  args: JsonObject,
): { record: GovernanceRecord | null; store: FileGovernanceStore | null } {
  const id = text(args.candidate_id ?? args.id);
  if (!id) return { record: null, store: null };
  if (args.target_scope === "global") {
    const store = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    return { record: getRecord(store, id), store };
  }
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, projectRoot(args)) });
  const record = getRecord(store, id);
  if (record) return { record, store };
  const globalStore = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
  return { record: getRecord(globalStore, id), store: globalStore };
}

function recordRef(record: GovernanceRecord | null): ContentRef | null {
  if (!record) return null;
  return contentRefOf((record as unknown as JsonObject).content_ref);
}

/**
 * craft_context_markdown_view: read one Markdown content file by content_ref or record id.
 * Returns the raw Markdown body in `content`, plus a content-free receipt.
 */
export function contextMarkdownView(
  paths: Parameters<typeof projectGovernancePath>[0],
  store: CraftStore,
  args: JsonObject,
): JsonObject {
  const boundArgs = bound(args, store, "craft_context_markdown_view");
  let ref = contentRefOf(boundArgs.content_ref);
  let record: GovernanceRecord | null = null;
  if (!ref) {
    const found = findRecord(paths, boundArgs);
    record = found.record;
    ref = recordRef(record);
  }
  if (!ref) throw new Error("content_ref or a record id with content_ref is required");
  const body = readMarkdownContent(paths, ref, store.contentStore);
  return {
    ok: true,
    content: body,
    format: "markdown",
    content_ref: ref,
    ...(record ? { receipt: { id: record.id, status: record.status, scenario_key: record.scenario_key, version: record.version, content_digest: record.content_digest } } : {}),
  };
}

/**
 * craft_context_markdown_browse: list governance records with a content-free receipt.
 * Each entry with a content_ref is marked as human-readable; `view` can open it.
 */
export function contextMarkdownBrowse(
  paths: Parameters<typeof projectGovernancePath>[0],
  store: CraftStore,
  args: JsonObject,
): JsonObject {
  const boundArgs = bound(args, store, "craft_context_markdown_browse");
  const limit = Math.max(0, Math.min(100, Number(boundArgs.limit ?? 20)));
  const root = projectRoot(boundArgs);
  const fileStore = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
  const projectRecords = listSelfEvolutionRecords(fileStore, limit);
  const entries = projectRecords.map(record => ({
    id: record.id,
    status: record.status,
    scenario_key: record.scenario_key,
    domain: record.domain,
    content_digest: record.content_digest,
    version: record.version,
    human_readable: Boolean(recordRef(record)),
    content_ref: recordRef(record) ?? null,
  }));
  return {
    ok: true,
    scope: "project",
    project_root: root,
    total: entries.length,
    entries,
    content_free: true,
    hint: "Use craft_context_markdown_view with a content_ref or record id to read the Markdown body.",
  };
}

/**
 * craft_context_markdown_export: write one governance record's human-readable
 * body to a Markdown file and attach its content_ref through the governed
 * `attachContentRef` transition (version bump + history event).
 */
export function contextMarkdownExport(
  paths: Parameters<typeof projectGovernancePath>[0],
  store: CraftStore,
  args: JsonObject,
): JsonObject {
  const boundArgs = bound(args, store, "craft_context_markdown_export");
  const body = text(boundArgs.body ?? boundArgs.statement);
  if (!body) throw new Error("body is required for markdown export");
  const found = findRecord(paths, boundArgs);
  const record = found.record;
  if (!record) throw new Error("record not found");
  const fileStore = found.store ?? new FileGovernanceStore({ filePath: projectGovernancePath(paths, projectRoot(boundArgs)) });
  const scope = canonicalScope(boundArgs, record);
  const floor = resolveFrozenFloorForProject(paths, `project:${scope}`);
  const plannedWritePath = join(projectRoot(boundArgs), ".craft_data", "self-evolution", "markdown", `${record.id}.v${record.version + 1}.md`);
  const frozenDecision = decideFrozenFloorWrite(floor, plannedWritePath, "craft_context_markdown_export");
  if (!frozenDecision.allowed) {
    return { ok: false, denied: true, reason: frozenDecision.reason, audit_trace: frozenDecision.audit_trace };
  }
  const kind = (record.domain === "knowledge" || record.domain === "memory" || record.domain === "experience"
    ? record.domain : "knowledge") as "knowledge" | "memory" | "experience";
  const ref = writeMarkdownContent(paths, {
    kind,
    recordId: record.id,
    version: record.version + 1,
    scope: `project:${scope}`,
    body,
    title: text(boundArgs.title) || `${record.asset_kind}:${record.scenario_key}`,
    status: record.status,
    projectRoot: projectRoot(boundArgs),
    contentStore: store.contentStore,
  });
  const updated = attachContentRef(fileStore, { id: record.id, content_ref: ref as unknown as JsonObject });
  return {
    ok: true,
    id: record.id,
    path: ref.path,
    format: "markdown",
    content_ref: ref,
    content_digest: record.content_digest,
    version: updated.version,
    hint: "The Markdown file is the human-readable source; the governance record retains only content_ref and digest.",
  };
}

export function createMarkdownToolHandlers(
  paths: Parameters<typeof projectGovernancePath>[0],
  store: CraftStore,
): Record<string, ToolHandler> {
  return {
    craft_context_markdown_export: (args: JsonObject) => contextMarkdownExport(paths, store, args),
    craft_context_markdown_view: (args: JsonObject) => contextMarkdownView(paths, store, args),
    craft_context_markdown_browse: (args: JsonObject) => contextMarkdownBrowse(paths, store, args),
  };
}
