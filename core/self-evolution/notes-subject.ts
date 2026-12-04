import { createHash } from "node:crypto";
import type {
  JsonObject,
  NoteSubject,
  NoteSubjectType,
  ScopeEnvelope,
  SelfEvolutionStore,
} from "./types.ts";
import { isNoteSubjectType, NOTE_SUBJECT_TYPES } from "./types.ts";
import { getWorldEntity, normalizeScope, resolveWorldEntity, scopesCompatible } from "./world-model.ts";

const NOTE_KIND = "self_evolution_note";
const FORBIDDEN_FIELDS = ["steps", "script", "script_body", "decision", "acceptance", "procedure"] as const;

export interface CreateNoteInput {
  readonly subject_type: NoteSubjectType;
  readonly subject_ref: string;
  readonly scope_envelope: ScopeEnvelope;
  readonly text: string;
  readonly source_refs?: readonly JsonObject[];
  readonly status?: "observed" | "confirmed";
}

function text(value: unknown, field: string, max = 500): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  const result = value.trim();
  if (result.length > max) throw new Error(`${field} exceeds ${max} characters`);
  return result;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function objects(value: unknown, field: string): JsonObject[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${field}[${index}] must be an object`);
    return item as JsonObject;
  });
}

function asNote(row: JsonObject): NoteSubject {
  return {
    id: String(row.id),
    version: Number(row.version ?? 1),
    subject_type: row.subject_type as NoteSubjectType,
    subject_ref: String(row.subject_ref),
    scope_envelope: normalizeScope(row.scope_envelope),
    text: String(row.text),
    source_refs: objects(row.source_refs, "source_refs"),
    status: row.status as NoteSubject["status"],
  };
}

function stableSubjectRef(value: unknown): string {
  const result = text(value, "subject_ref", 1_000);
  if (!/^[a-z][a-z0-9._:/-]{0,255}$/iu.test(result)) throw new Error("subject_ref must be a stable World reference");
  if (/^(?:https?:)?\/\//.test(result)) {
    throw new Error("subject_ref must not be a raw URL or absolute path");
  }
  return result;
}

export function noteId(subjectType: NoteSubjectType, subjectRef: string, scope: ScopeEnvelope): string {
  return `note:${digest({ subjectType, subjectRef, scope }).slice(0, 24)}`;
}

export function assertNoteSubjectInput(input: unknown): CreateNoteInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("note input must be an object");
  const value = input as JsonObject;
  if (FORBIDDEN_FIELDS.some((field) => Object.hasOwn(value, field))) {
    throw new Error("Notes cannot carry procedure, acceptance, script or decision content");
  }
  if (!isNoteSubjectType(value.subject_type)) {
    throw new Error(`note subject_type must be one of: ${NOTE_SUBJECT_TYPES.join(", ")}`);
  }
  const status = value.status ?? "observed";
  if (status !== "observed" && status !== "confirmed") throw new Error("note status must be observed or confirmed");
  return {
    subject_type: value.subject_type,
    subject_ref: stableSubjectRef(value.subject_ref),
    scope_envelope: normalizeScope(value.scope_envelope),
    text: text(value.text, "text", 500),
    source_refs: objects(value.source_refs, "source_refs"),
    status,
  };
}

export function createNote(store: SelfEvolutionStore, input: CreateNoteInput): NoteSubject {
  const normalized = assertNoteSubjectInput(input);
  const id = noteId(normalized.subject_type, normalized.subject_ref, normalized.scope_envelope);
  const prior = store.find(NOTE_KIND, id);
  if (prior) return asNote(prior);
  return asNote(store.create(NOTE_KIND, id, {
    ...normalized,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
}

export function confirmNote(store: SelfEvolutionStore, id: string, expectedVersion?: number): NoteSubject {
  const row = store.find(NOTE_KIND, text(id, "id", 300));
  if (!row) throw new Error("note not found");
  if (row.status === "revoked") throw new Error("revoked note cannot be confirmed");
  const version = Number(row.version ?? 1);
  if (expectedVersion !== undefined && expectedVersion !== version) throw new Error("note version mismatch");
  return asNote(store.save(NOTE_KIND, String(row.id), {
    ...asNote(row), status: "confirmed", version: version + 1, updated_at: new Date().toISOString(),
  }, version));
}

export function revokeNote(store: SelfEvolutionStore, id: string, expectedVersion?: number, reason = "revoked"): NoteSubject {
  const row = store.find(NOTE_KIND, text(id, "id", 300));
  if (!row) throw new Error("note not found");
  const version = Number(row.version ?? 1);
  if (expectedVersion !== undefined && expectedVersion !== version) throw new Error("note version mismatch");
  return asNote(store.save(NOTE_KIND, String(row.id), {
    ...asNote(row), status: "revoked", version: version + 1, updated_at: new Date().toISOString(),
    revoked_reason: text(reason, "reason", 300),
  }, version));
}

/** Advisory observation lookup for one unambiguous object in the current project. */
export function observedWorldNotes(store: SelfEvolutionStore, query: string, scope: ScopeEnvelope): NoteSubject[] {
  if (query.length > 300) return [];
  const entity = resolveWorldEntity(store, query, scope);
  if (!entity || ["stale", "revoked", "merged", "needs_review"].includes(entity.status)) return [];
  return store.list(NOTE_KIND, 5, row => row.status === "observed" && row.subject_ref === entity.id
    && row.subject_type === entity.kind && scopesCompatible(scope, normalizeScope(row.scope_envelope)), false).map(asNote);
}

export function listNotes(
  store: SelfEvolutionStore,
  scope?: ScopeEnvelope,
  subjectType?: NoteSubjectType,
  status?: NoteSubject["status"],
): NoteSubject[] {
  const normalizedScope = scope === undefined ? undefined : normalizeScope(scope);
  if (subjectType !== undefined && !isNoteSubjectType(subjectType)) throw new Error("unsupported note subject_type");
  return store.list(NOTE_KIND, 10_000, (row) => {
    const note = asNote(row);
    if (subjectType !== undefined && note.subject_type !== subjectType) return false;
    if (status !== undefined && note.status !== status) return false;
    return normalizedScope === undefined || scopesCompatible(normalizedScope, note.scope_envelope);
  }, false).map(asNote);
}
