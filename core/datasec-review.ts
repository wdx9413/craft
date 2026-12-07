import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { listSessionMappings, TokenVault } from "@craft/capability-datasec/vault";

/** Where the hooks keep their private state. Mirrors bin/craft-datasec-hook.ts. */
export function datasecRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CRAFT_DATASEC_DIR ?? join(homedir(), ".craft-datasec");
}

interface Hit { rule: string; digest: string }
interface NotifyEntry {
  at?: unknown; mode?: unknown; host?: unknown; event?: unknown; count?: unknown; rules?: unknown;
  session_hash?: unknown; hits?: unknown;
}

/** The tail of the log is enough to review recent hits; a large log must not be read whole. */
const TAIL_BYTES = 256 * 1024;
const MAX_ITEMS = 200;

export interface ReviewItem {
  host: "claude" | "codex";
  session_hash: string;
  rule: string;
  digest: string;
  /** Masked value from the encrypted vault; null when the mapping was already swept. */
  preview: string | null;
  at: string | null;
  approved: boolean;
  /** A previous `--keep` decision. The value stays redacted; the record is only for review. */
  kept: boolean;
  /** False once SessionEnd or the TTL sweep removed the session: an approval cannot be recorded. */
  session_available: boolean;
}

export interface ReviewList { root: string; items: ReviewItem[]; log_present: boolean }

function readTail(path: string): string {
  const stat = statSync(path);
  const length = Math.min(stat.size, TAIL_BYTES);
  if (!length) return "";
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, stat.size - length);
    const text = buffer.toString("utf8");
    // A truncated first line is not a record.
    return stat.size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } finally { closeSync(fd); }
}

function isHit(value: unknown): value is Hit {
  if (value === null || typeof value !== "object") return false;
  const hit = value as Record<string, unknown>;
  return typeof hit.rule === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(hit.rule)
    && typeof hit.digest === "string" && /^[a-f0-9]{32}$/.test(hit.digest);
}

/** True when the session directory still exists, so an approval could be recorded. */
function sessionAvailable(root: string, host: "claude" | "codex", session: string): boolean {
  try { return existsSync(join(root, host, session)); } catch { return false; }
}

/** Lists per-value hits that ask mode recorded. Nothing here decrypts or returns a raw value. */
export function listDatasecReview(root = datasecRoot()): ReviewList {
  const log = join(root, "notify-log.jsonl");
  if (!existsSync(log)) return { root, items: [], log_present: false };
  const seen = new Set<string>();
  const items: ReviewItem[] = [];
  const previews = new Map<string, Map<string, string>>();
  const availability = new Map<string, boolean>();
  const availableFor = (host: "claude" | "codex", session: string): boolean => {
    const key = `${host}\0${session}`;
    let value = availability.get(key);
    if (value === undefined) { value = sessionAvailable(root, host, session); availability.set(key, value); }
    return value;
  };
  const previewFor = (host: "claude" | "codex", session: string, rule: string, digest: string): string | null => {
    const key = `${host}\0${session}`;
    let map = previews.get(key);
    if (!map) {
      map = new Map();
      try {
        for (const mapping of listSessionMappings(root, host, session)) map.set(`${mapping.rule}\0${mapping.digest}`, mapping.preview);
      } catch { /* A swept or unreadable session simply has no preview. */ }
      previews.set(key, map);
    }
    return map.get(`${rule}\0${digest}`) ?? null;
  };
  for (const line of readTail(log).split("\n")) {
    if (!line) continue;
    let entry: NotifyEntry;
    try { entry = JSON.parse(line) as NotifyEntry; } catch { continue; }
    if (entry.mode !== "ask" || (entry.host !== "claude" && entry.host !== "codex")
      || typeof entry.session_hash !== "string" || !/^[a-f0-9]{64}$/.test(entry.session_hash)
      || !Array.isArray(entry.hits)) continue;
    for (const hit of entry.hits) {
      if (!isHit(hit)) continue;
      const id = `${entry.host}\0${entry.session_hash}\0${hit.rule}\0${hit.digest}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({ host: entry.host, session_hash: entry.session_hash, rule: hit.rule, digest: hit.digest,
        preview: previewFor(entry.host, entry.session_hash, hit.rule, hit.digest),
        at: typeof entry.at === "string" ? entry.at : null, approved: false, kept: false,
        session_available: availableFor(entry.host, entry.session_hash) });
      if (items.length >= MAX_ITEMS) break;
    }
    if (items.length >= MAX_ITEMS) break;
  }
  // Mark approvals that are already in place so a second review run is not confusing.
  const kept = readDecisions(root);
  for (const item of items) {
    try { item.approved = isAllowed(root, item); } catch { item.approved = false; }
    item.kept = kept.has(`${item.host}\0${item.session_hash}\0${item.rule}\0${item.digest}`);
  }
  return { root, items, log_present: true };
}

/** Session+rule+digest keys the user already decided to keep redacted. */
function readDecisions(root: string): Set<string> {
  const path = join(root, "review-decisions.jsonl");
  const keys = new Set<string>();
  if (!existsSync(path)) return keys;
  let content: string;
  try { content = readFileSync(path, "utf8"); } catch { return keys; }
  for (const line of content.split("\n")) {
    if (!line) continue;
    try {
      const record = JSON.parse(line) as { schema?: unknown; host?: unknown; session_hash?: unknown; rule?: unknown; digest?: unknown; decision?: unknown };
      if (record.schema !== "craft.datasec.decision.v1" || record.decision !== "redact" || typeof record.host !== "string"
        || typeof record.session_hash !== "string" || typeof record.rule !== "string" || typeof record.digest !== "string") continue;
      keys.add(`${record.host}\0${record.session_hash}\0${record.rule}\0${record.digest}`);
    } catch { /* Ignore a torn line. */ }
  }
  return keys;
}

/** True when the session's allowlist already contains this rule+digest. */
function isAllowed(root: string, item: ReviewItem): boolean {
  const allow = join(root, item.host, item.session_hash, "allow.jsonl");
  if (!existsSync(allow)) return false;
  let content: string;
  try { content = readFileSync(allow, "utf8"); } catch { return false; }
  return content.split("\n").some(line => {
    if (!line) return false;
    try {
      const record = JSON.parse(line) as { schema?: unknown; rule?: unknown; digest?: unknown };
      return record.schema === "craft.datasec.allow.v1" && record.rule === item.rule && record.digest === item.digest;
    } catch { return false; }
  });
}

/** ask-mode decision "放行原文": later hits of this exact value in this session are untouched. */
export function approveDatasecValue(item: Pick<ReviewItem, "host" | "session_hash" | "rule" | "digest">,
  root = datasecRoot()): { approved: true; rule: string; digest: string } {
  TokenVault.allowDigest(root, item.host, item.session_hash, item.rule, item.digest);
  return { approved: true, rule: item.rule, digest: item.digest };
}

/**
 * Decision "保持脱敏": the value stays redacted for this session. The pending entry is recorded
 * so that a later review run does not present the same decision again.
 */
export function keepDatasecRedacted(item: Pick<ReviewItem, "host" | "session_hash" | "rule" | "digest">,
  root = datasecRoot()): { approved: false; rule: string; digest: string } {
  const decision = join(root, "review-decisions.jsonl");
  const line = JSON.stringify({ at: new Date().toISOString(), schema: "craft.datasec.decision.v1",
    host: item.host, session_hash: item.session_hash, rule: item.rule, digest: item.digest, decision: "redact" }) + "\n";
  writeFileSync(decision, line, { flag: "a", mode: 0o600 });
  return { approved: false, rule: item.rule, digest: item.digest };
}
