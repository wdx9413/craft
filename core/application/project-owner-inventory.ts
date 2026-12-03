import { createHash, randomUUID } from "node:crypto";
import type { CraftStore, JsonObject } from "../infrastructure/store.ts";

type Scope = { kind: string; id?: string };
type Row = { kind: string; id: string; version: number; bytes: number; created_at: string; updated_at: string; snapshot: string | null };
type Cursor = { owner: string; project_id: string; instance: string; data_version: number; changes: number; after: [string, string, number] };
const instances = new WeakMap<CraftStore, string>();
const DOMAINS = ["knowledge", "memory", "experience", "notes", "context", "evolution"];

function digest(value: string): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function canonical(id: string): string { return id.startsWith("project:") ? id.slice(8) : id; }
function scope(value: unknown): Scope | null {
  if (typeof value === "string") {
    const colon = value.indexOf(":");
    if (colon < 0) return value && value !== "project" ? { kind: value } : null;
    const kind = value.slice(0, colon), id = value.slice(colon + 1);
    return kind && id ? { kind, id } : null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  return typeof item.kind === "string" && item.kind && typeof item.id === "string" && item.id ? { kind: item.kind, id: item.id } : null;
}

function ownership(raw: string, projectId: string, kind?: string, id?: string): "match" | "other" | "unknown" {
  if (kind === "project_lifecycle" || kind === "project_lifecycle_scan") return "other";
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return "unknown"; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "unknown";
  if (kind === "project_identity" && typeof id === "string" && canonical(id) === canonical(projectId)) {
    const identity = payload.canonical_scope;
    if (identity && typeof identity === "object" && !Array.isArray(identity)
      && (identity as Record<string, unknown>).kind === "project"
      && canonical(String((identity as Record<string, unknown>).id ?? "")) === canonical(projectId)) return "match";
    return "unknown";
  }
  const declared: Scope[] = [];
  const add = (value: unknown): boolean => { const parsed = scope(value); if (!parsed) return false; declared.push(parsed); return true; };
  if (payload.scope != null && !add(payload.scope)) return "unknown";
  if (payload.scope_kind != null || payload.scope_id != null) {
    if (!add({ kind: payload.scope_kind, id: payload.scope_id })) return "unknown";
  }
  for (const field of ["project_scope_id", "project_id"]) {
    if (payload[field] != null && !add({ kind: "project", id: payload[field] })) return "unknown";
  }
  if (payload.metadata != null) {
    if (!payload.metadata || typeof payload.metadata !== "object" || Array.isArray(payload.metadata)) return "unknown";
    const metadata = payload.metadata as Record<string, unknown>;
    if (metadata.scope != null && !add(metadata.scope)) return "unknown";
    if (metadata.project_scope_id != null && !add({ kind: "project", id: metadata.project_scope_id })) return "unknown";
  }
  for (const domain of DOMAINS) {
    const pointer = payload[`_${domain}_partition`];
    if (pointer == null) continue;
    if (!pointer || typeof pointer !== "object" || Array.isArray(pointer) || !add((pointer as Record<string, unknown>).scope)) return "unknown";
  }
  if (!declared.length) return "unknown";
  const first = declared[0]!;
  if (declared.some(item => item.kind !== first.kind || (item.kind === "project" ? canonical(item.id!) !== canonical(first.id!) : item.id !== first.id))) return "unknown";
  return first.kind === "project" ? canonical(first.id!) === canonical(projectId) ? "match" : "other" : "other";
}

function instance(store: CraftStore): string {
  const existing = instances.get(store);
  if (existing) return existing;
  const id = randomUUID(); instances.set(store, id); return id;
}

function revision(store: CraftStore): { data_version: number; changes: number } {
  const version = store.database.prepare("PRAGMA data_version").get() as { data_version: number };
  const changes = store.database.prepare("SELECT total_changes() AS value").get() as { value: number };
  return { data_version: Number(version.data_version), changes: Number(changes.value) };
}

function readCursor(value: unknown, owner: string, projectId: string, store: CraftStore): Cursor | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length > 4096) throw new Error("project owner inventory cursor is invalid");
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
    if (parsed.owner !== owner || parsed.project_id !== projectId || parsed.instance !== instance(store)
      || !Array.isArray(parsed.after) || parsed.after.length !== 3 || typeof parsed.after[0] !== "string" || typeof parsed.after[1] !== "string"
      || !Number.isSafeInteger(parsed.after[2]) || !Number.isSafeInteger(parsed.data_version) || !Number.isSafeInteger(parsed.changes)) throw new Error("invalid");
    return parsed;
  } catch { throw new Error("project owner inventory cursor is invalid or belongs to a different store"); }
}

/** Inventory central catalog versions only. Each page is bounded and no record body is returned. */
export function projectOwnerInventory(store: CraftStore | undefined, owner: string, projectId: string, args: { cursor?: string; limit?: number; include_payload?: boolean } = {}) {
  if (!owner || !projectId || !canonical(projectId)) throw new Error("project owner inventory requires an owner and project identity");
  const limit = args.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("project owner inventory limit must be 1..100");
  const base = { owner, scope: "central_catalog_history_only", snapshot_scope: "page_only", project_content_verified: false,
    raw_content_stored: false, inventory_complete: false, archive_ready: false };
  if (!store) return { ...base, status: "unknown", reason: "owner_unavailable", records: [], unknown_count: null, scanned_count: null, has_more: null, next_cursor: null };
  const cursor = readCursor(args.cursor, owner, projectId, store);
  try {
    store.find("project_lifecycle", projectId, undefined, false);
    const before = revision(store);
    if (cursor && (cursor.data_version !== before.data_version || cursor.changes !== before.changes)) {
      return { ...base, status: "unknown", reason: "catalog_changed_restart_required", records: [], unknown_count: null, scanned_count: null, has_more: null, next_cursor: null };
    }
    const page = store.readSnapshot(database => {
      const statement = database.prepare(`SELECT kind,id,version,created_at,updated_at,length(CAST(payload_json AS BLOB)) AS bytes,
        CASE WHEN length(CAST(payload_json AS BLOB)) <= 1048576 THEN payload_json END AS snapshot FROM records
        ${cursor ? "WHERE (kind,id,version) > (?,?,?)" : ""} ORDER BY kind,id,version LIMIT ?`);
      const rows = cursor ? statement.iterate(...cursor.after, limit + 1) : statement.iterate(limit + 1);
      const records: Array<{ kind: string; id: string; version: number; created_at: string; updated_at: string; metadata_bytes: number; payload_digest: string; payload_json?: string }> = [];
      let unknown = 0, scanned = 0, hasMore = false;
      let last: Row | undefined;
      for (const value of rows) {
        if (scanned === limit) { hasMore = true; break; }
        const row = value as Row; scanned++; last = row;
        const result = row.snapshot === null ? "unknown" : ownership(row.snapshot, projectId, row.kind, row.id);
        if (result === "unknown") unknown++;
        if (result === "match") {
          const record = { kind: row.kind, id: row.id, version: Number(row.version), created_at: row.created_at, updated_at: row.updated_at,
            metadata_bytes: Number(row.bytes), payload_digest: digest(row.snapshot!) };
          if (args.include_payload) {
            try {
              const payload: unknown = JSON.parse(row.snapshot!);
              if (!payload || typeof payload !== "object" || Array.isArray(payload)) { unknown++; continue; }
              records.push({ ...record, payload_json: row.snapshot! });
            } catch { unknown++; }
          } else records.push(record);
        }
      }
      statement.columns();
      return { records, unknown, scanned, hasMore, last: last && [last.kind, last.id, Number(last.version)] as [string, string, number] };
    });
    const afterRead = revision(store);
    if (afterRead.data_version !== before.data_version || afterRead.changes !== before.changes) {
      return { ...base, status: "unknown", reason: "catalog_changed_restart_required", records: [], unknown_count: null, scanned_count: null, has_more: null, next_cursor: null };
    }
    const nextCursor = page.hasMore && page.last ? Buffer.from(JSON.stringify({ owner, project_id: projectId, instance: instance(store),
      data_version: before.data_version, changes: before.changes, after: page.last } satisfies Cursor)).toString("base64url") : null;
    return { ...base, status: "observed", reason: page.unknown ? "unknown_ownership_in_page" : null, records: page.records, unknown_count: page.unknown,
      scanned_count: page.scanned, has_more: nextCursor !== null, next_cursor: nextCursor };
  } catch {
    return { ...base, status: "unknown", reason: "owner_catalog_unavailable", records: [], unknown_count: null, scanned_count: null, has_more: null, next_cursor: null };
  }
}
