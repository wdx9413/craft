import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CraftPaths } from "craft-common-store-local/paths";
import { projectStorageDirectory } from "craft-common-store-local/paths";
import type {
  AssetDomain,
  AssetKind,
  AssetRef,
  GovernanceRecord,
  JsonObject,
  ScopeEnvelope,
  SelfEvolutionStatus,
  SelfEvolutionStore,
} from "./types.ts";

export const GOVERNANCE_SCHEMA_VERSION = 1;
export const GOVERNANCE_KIND = "self_evolution_governance";
export const LEGACY_CONTENT_KIND = "self_evolution_content";
export const LEGACY_PROMOTION_KIND = "self_evolution_promotion";
export const MIGRATION_KIND = "self_evolution_migration";

export interface GovernanceFileStoreOptions {
  readonly filePath: string;
  readonly now?: () => string;
}

export interface GovernanceStoreFile {
  readonly schema_version: number;
  readonly rows: Record<string, JsonObject>;
}

export interface MigrationReport {
  readonly source: string | null;
  readonly target: string;
  readonly imported: number;
  readonly skipped: number;
  readonly mapped: Readonly<Record<string, SelfEvolutionStatus>>;
  readonly content_stored: false;
}

type ScopeLike = ScopeEnvelope | JsonObject;

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex")}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function key(kind: string, id: string): string {
  return `${kind}:${id}`;
}

function readRegularFile(path: string): string {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("governance file must be a regular file");
  return readFileSync(path, "utf8");
}

function ensureRegularDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("governance path must use regular directories");
}


export function assertPathWithin(base: string, target: string): void {
  const root = resolve(base);
  const candidate = resolve(target);
  const rel = relative(root, candidate);
  if (rel === "" || rel === ".") return;
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("governance path escapes its data root");
}

export interface FailedWriteCleanupOperations {
  readonly close: (handle: number) => void;
  readonly remove: (path: string) => void;
}


export function cleanupFailedWrite(
  handle: number | null,
  temporary: string,
  operations: FailedWriteCleanupOperations = { close: closeSync, remove: (path) => rmSync(path, { force: true }) },
): void {
  if (handle !== null) {
    try { operations.close(handle); } catch {  }
  }
  try { operations.remove(temporary); } catch {  }
}


export function setPrivatePermissions(
  path: string,
  platform = process.platform,
  chmod: (path: string, mode: number) => void = chmodSync,
): void {
  if (platform !== "win32") chmod(path, 0o600);
}

function atomicWriteJson(path: string, value: unknown): void {
  const parent = dirname(path);
  ensureRegularDirectory(parent);
  assertPathWithin(parent, path);
  const temporary = join(parent, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: number | null = null;
  try {
    handle = openSync(temporary, "wx", 0o600);
    writeFileSync(handle, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fsyncSync(handle);
    closeSync(handle);
    handle = null;
    renameSync(temporary, path);
    setPrivatePermissions(path);
  } catch (error) {
    cleanupFailedWrite(handle, temporary);
    throw error;
  }
}

function parseRows(raw: string, source: string): Record<string, JsonObject> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error(`governance store is malformed: ${source}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`governance store is malformed: ${source}`);
  const value = parsed as JsonObject;
  const candidate = value.rows === undefined ? value : value.rows;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error(`governance store is malformed: ${source}`);
  const rows: Record<string, JsonObject> = {};
  for (const [entryKey, entry] of Object.entries(candidate as JsonObject)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`governance store row is malformed: ${source}`);
    rows[entryKey] = entry as JsonObject;
  }
  return rows;
}


export class FileGovernanceStore implements SelfEvolutionStore {
  readonly filePath: string;
  private readonly now: () => string;
  private rows: Record<string, JsonObject>;

  constructor(options: GovernanceFileStoreOptions) {
    this.filePath = resolve(options.filePath);
    this.now = options.now ?? (() => new Date().toISOString());
    this.rows = existsSync(this.filePath) ? parseRows(readRegularFile(this.filePath), this.filePath) : {};
    if (Object.keys(this.rows).length) this.mirrorAll();
  }

  find(kind: string, id: string, version?: number, hydrate?: boolean): JsonObject | null {
    void hydrate;
    const row = this.rows[key(kind, id)];
    if (!row) return null;
    if (version !== undefined && Number(row.version) !== version) return null;
    return structuredClone(row);
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    const entryKey = key(kind, id);
    if (this.rows[entryKey]) throw new Error(`${kind} already exists: ${id}`);
    return this.write(kind, id, { ...payload, id, version: Number(payload.version ?? 1) });
  }

  save(kind: string, id: string, payload: JsonObject, version?: number): JsonObject {
    return this.write(kind, id, { ...payload, id, ...(version === undefined ? {} : { version }) });
  }

  list(kind: string, limit = 20, predicate?: (record: JsonObject) => boolean, hydrate?: boolean): JsonObject[] {
    void hydrate;
    return Object.entries(this.rows)
      .filter(([entryKey]) => entryKey.startsWith(`${kind}:`))
      .map(([, value]) => structuredClone(value))
      .filter((value) => predicate === undefined || predicate(value))
      .slice(0, Math.max(0, limit));
  }


  importMany(kind: string, records: readonly JsonObject[]): number {
    return this.importBatch(records.map((record) => ({ kind, id: text(record.id), payload: record })));
  }


  importBatch(records: readonly { readonly kind: string; readonly id: string; readonly payload: JsonObject }[]): number {
    const next = { ...this.rows };
    let imported = 0;
    for (const record of records) {
      const id = text(record.id);
      if (!id) throw new Error("governance import record requires id");
      const entryKey = key(record.kind, id);
      if (next[entryKey]) continue;
      next[entryKey] = { ...record.payload, id };
      imported += 1;
    }
    if (imported > 0) {
      this.rows = next;
      this.persist();
    }
    return imported;
  }

  private write(kind: string, id: string, payload: JsonObject): JsonObject {
    const next = { ...this.rows, [key(kind, id)]: payload };
    this.rows = next;
    this.persist();
    return structuredClone(payload);
  }

  private persist(): void {
    const value: GovernanceStoreFile = { schema_version: GOVERNANCE_SCHEMA_VERSION, rows: this.rows };
    atomicWriteJson(this.filePath, value);
    this.mirrorAll();
  }

  /**
   * Every governance record gets a human-readable metadata sidecar next to the
   * governance JSON. Bodies stay in content_ref; this file only makes the
   * record's status, scope, history and readability discoverable in the folder.
   */
  private mirrorAll(): void {
    const directory = join(dirname(this.filePath), "records");
    try {
      ensureRegularDirectory(directory);
      for (const row of Object.values(this.rows)) {
        if (typeof row.asset_kind !== "string" || typeof row.id !== "string") continue;
        const digest = createHash("sha256").update(row.id).digest("hex").slice(0, 12);
        const safeId = row.id.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80);
        const path = join(directory, `${safeId}-${digest}.md`);
        const scope = row.scope_envelope as JsonObject | undefined;
        const contentRef = row.content_ref as JsonObject | undefined;
        const history = Array.isArray(row.history) ? row.history as JsonObject[] : [];
        const feedback = Array.isArray(row.feedback) ? row.feedback as JsonObject[] : [];
        const lines = [
          "---",
          `record_id: ${JSON.stringify(String(row.id))}`,
          `asset_kind: ${JSON.stringify(String(row.asset_kind))}`,
          `status: ${JSON.stringify(String(row.status ?? "unknown"))}`,
          `scenario_key: ${JSON.stringify(String(row.scenario_key ?? ""))}`,
          `version: ${Number(row.version ?? 1)}`,
          `content_digest: ${JSON.stringify(String(row.content_digest ?? ""))}`,
          `scope_visibility: ${JSON.stringify(String(scope?.visibility ?? ""))}`,
          `scope_project_ids: ${JSON.stringify(Array.isArray(scope?.project_ids) ? scope.project_ids.join(", ") : "")}`,
          `human_readable: ${contentRef && typeof contentRef.path === "string" ? "true" : "false"}`,
          `content_ref: ${JSON.stringify(contentRef && typeof contentRef.path === "string" ? String(contentRef.path) : "")}`,
          `updated_at: ${JSON.stringify(String(row.updated_at ?? ""))}`,
          "---",
          "",
          `# ${String(row.asset_kind)} · ${String(row.scenario_key ?? "")}`,
          "",
          `- 状态：${String(row.status ?? "unknown")}`,
          `- 范围：${String(scope?.visibility ?? "未记录")}${Array.isArray(scope?.project_ids) && scope.project_ids.length ? ` / ${scope.project_ids.join(", ")}` : ""}`,
          `- 版本：${Number(row.version ?? 1)}`,
          `- 内容摘要：${String(row.content_digest ?? "")}`,
          `- 正文：${contentRef && typeof contentRef.path === "string" ? String(contentRef.path) : "尚未导出 Markdown 正文"}`,
          "",
          "## 历史",
          "",
          ...(history.length ? history.map(event => `- ${String(event.type ?? "event")} · ${String(event.at ?? "")}${event.status ? ` · ${String(event.status)}` : ""}`) : ["- 暂无"]),
          "",
          "## 反馈",
          "",
          ...(feedback.length ? feedback.map(item => `- ${String(item.status ?? "feedback")} · ${String(item.at ?? "")}`) : ["- 暂无"]),
          "",
          "<!-- 本文件是治理元数据镜像；正文以 content_ref 指向的 Markdown 为准。 -->",
          "",
        ];
        const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(temporary, lines.join("\n"), { encoding: "utf8", mode: 0o600, flag: "wx" });
        renameSync(temporary, path);
      }
    } catch {
      // A read-only or partially mounted governance store must not fail the
      // governance write because a convenience mirror could not be written.
    }
  }


  status(): JsonObject {
    const governance = Object.values(this.rows).filter((row) => typeof row.asset_kind === "string");
    const byStatus: Record<string, number> = {};
    for (const row of governance) {
      const status = text(row.status) || "unknown";
      byStatus[status] = (byStatus[status] ?? 0) + 1;
    }
    return { file: this.filePath, total: governance.length, by_status: byStatus, content_stored: false, updated_at: this.now() };
  }
}

export function projectGovernancePath(paths: CraftPaths, projectRootOrCanonicalScopeId: string): string {
  const scopeOrRoot = projectRootOrCanonicalScopeId.trim();
  if (scopeOrRoot.startsWith("project:")) {
    return unifiedProjectGovernancePath(paths, projectRootOrCanonicalScopeId);
  }
  return join(projectStorageDirectory(paths, scopeOrRoot), "self-evolution", "governance.json");
}


export function unifiedProjectGovernancePath(paths: CraftPaths, canonicalScopeId: string): string {
  const scope = text(canonicalScopeId).replace(/^project:/u, "");
  if (!scope) throw new Error("canonical project scope id is required");
  return join(paths.root, "projects", scope, "self-evolution", "governance.json");
}

export function globalGovernancePath(paths: CraftPaths): string {
  return join(paths.root, "self-evolution", "global", "governance.json");
}

function scopeVisibility(scope: ScopeLike): "global" | "project" | "user" | "device" {
  const value = object(scope);
  const visibility = text(value.visibility ?? value.scope_kind ?? value.kind);
  if (visibility === "global") return "global";
  if (visibility === "device") return "device";
  if (visibility === "user") return "user";
  return "project";
}


export function governancePathForScope(paths: CraftPaths, scope: ScopeLike, projectRoot?: string): string {
  if (scopeVisibility(scope) === "global") return globalGovernancePath(paths);
  if (!projectRoot?.trim()) throw new Error("project governance requires a canonical project root");
  return projectGovernancePath(paths, projectRoot);
}

export function legacyGovernancePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [env.PLUGIN_DATA, env.CRAFT_SELF_EVOLUTION_DATA_DIR]
    .map((value) => text(value))
    .filter(Boolean);
  return [...new Set(roots.map((root) => join(resolve(root), "self-evolution-store.json")))];
}

function assetKindForLegacy(entry: JsonObject): AssetKind {
  const explicit = text(entry.asset_kind);
  if (["decision", "fact", "rule", "preference", "procedure", "acceptance", "diagnostic", "script_artifact", "note"].includes(explicit)) {
    return explicit as AssetKind;
  }
  const domain = text(entry.domain);
  if (domain === "memory") return "preference";
  if (domain === "experience") return "procedure";
  return "fact";
}

function statusForLegacy(value: unknown): SelfEvolutionStatus {
  const status = text(value);
  if (status === "current") return "diagnostic";
  if (["candidate", "project_current", "project_confirmed", "global_candidate", "global_canary", "global_current",
    "diagnostic", "degraded", "revoked"].includes(status)) return status as SelfEvolutionStatus;
  return "diagnostic";
}

function scopeForLegacy(entry: JsonObject): ScopeEnvelope {
  const envelope = object(entry.scope_envelope);
  if (text(envelope.visibility)) return envelope as unknown as ScopeEnvelope;
  const projectScope = text(entry.project_scope_id ?? entry.projectScopeId);
  if (projectScope) return { visibility: "project", project_ids: [projectScope] };
  return { visibility: "global" };
}

function governanceFromLegacy(entry: JsonObject, now: string): GovernanceRecord {
  const assetKind = assetKindForLegacy(entry);
  const domain: AssetDomain = text(entry.domain) === "memory" || text(entry.domain) === "experience" || text(entry.domain) === "notes"
    ? text(entry.domain) as AssetDomain
    : assetKind === "preference" ? "memory" : assetKind === "procedure" || assetKind === "acceptance" || assetKind === "diagnostic" || assetKind === "script_artifact"
      ? "experience" : assetKind === "note" ? "notes" : "knowledge";
  const id = text(entry.id);
  const contentDigest = text(entry.content_digest ?? entry.statement_digest) || digest(entry);
  const assetRef: AssetRef = object(entry.asset_ref) as unknown as AssetRef;
  const status = statusForLegacy(entry.status);
  const history = array(entry.history).filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item));
  const feedback = array(entry.feedback).filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item));
  return {
    id,
    asset_kind: assetKind,
    asset_ref: assetRef.id ? assetRef : { kind: "artifact", id, version: Number(entry.version ?? 1), digest: contentDigest },
    content_digest: contentDigest,
    scenario_key: text(entry.scenario_key) || "general",
    domain,
    scope_envelope: scopeForLegacy(entry),
    status,
    version: Number.isSafeInteger(Number(entry.version)) && Number(entry.version) > 0 ? Number(entry.version) : 1,
    source_refs: array(entry.source_refs).filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item)),
    evidence_refs: array(entry.evidence_refs).map(text).filter(Boolean),
    evaluation_refs: array(entry.evaluation_refs).map(text).filter(Boolean),
    promotion_refs: array(entry.promotion_refs).map(text).filter(Boolean),
    history: [...history, { type: "legacy_migration", at: now, previous_status: text(entry.status) }],
    feedback,
    created_at: text(entry.created_at) || now,
    updated_at: now,
  };
}


export function migrateLegacyGovernance(input: {
  readonly legacyPath?: string | null;
  readonly targetPath: string;
  readonly now?: () => string;
}): MigrationReport {
  const now = input.now ?? (() => new Date().toISOString());
  const target = resolve(input.targetPath);
  const source = input.legacyPath ? resolve(input.legacyPath) : null;
  if (!source || !existsSync(source)) {
    return { source, target, imported: 0, skipped: 0, mapped: {}, content_stored: false };
  }
  const rows = parseRows(readRegularFile(source), source);
  const targetStore = new FileGovernanceStore({ filePath: target, now });
  const mapped: Record<string, SelfEvolutionStatus> = {};
  const candidates: GovernanceRecord[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const [entryKey, entry] of Object.entries(rows)) {
    const kind = entryKey.split(":", 1)[0];
    if (kind !== LEGACY_CONTENT_KIND && kind !== LEGACY_PROMOTION_KIND) { skipped += 1; continue; }
    const id = text(entry.id) || entryKey.slice(kind.length + 1);
    if (!id) { skipped += 1; continue; }
    if (seen.has(id)) { skipped += 1; continue; }
    if (targetStore.find(GOVERNANCE_KIND, id)) { skipped += 1; continue; }
    const record = governanceFromLegacy({ ...entry, id }, now());
    candidates.push(record);
    seen.add(id);
    mapped[record.id] = record.status;
  }
  const auditId = `migration:${digest(source).slice(7, 31)}`;
  const audit = {
    source_digest: digest(source),
    target,
    imported: candidates.length,
    skipped,
    mapped_statuses: mapped,
    content_stored: false,
    at: now(),
  };
  targetStore.importBatch([
    ...candidates.map((record) => ({ kind: GOVERNANCE_KIND, id: record.id, payload: record as unknown as JsonObject })),
    { kind: MIGRATION_KIND, id: auditId, payload: audit },
  ]);
  return { source, target, imported: candidates.length, skipped, mapped, content_stored: false };
}


export function discoverLegacyGovernance(env: NodeJS.ProcessEnv = process.env): string[] {
  return legacyGovernancePaths(env).filter((path) => existsSync(path));
}
