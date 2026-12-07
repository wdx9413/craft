import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Evidence helpers for the paired coding pilot.
 *
 * Two failure modes made an earlier pilot look successful for the wrong reason:
 *
 *  1. Project-scoped Memory is written to `<project>/.craft_data/memory/md`, so
 *     the agent can simply open the file. An "enable" run then passes without
 *     Craft injecting anything, and the control arm only fails because the file
 *     is absent — not a memory-injection experiment at all.
 *  2. A default 2.5s Hook watchdog dropped the first prompt's injection on a
 *     cold start, which also looks like "no memory".
 *
 * The pilot therefore seeds global Memory (body lives in the data root, never in
 * the fixture tree), audits the fixture tree for a leaked body, and records the
 * observed injection state and latency from the Hook trace.
 */

export function contentDigest(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

export interface ProjectTreeAudit {
  /** True when no file under the fixture tree contains the seeded Memory body. */
  readonly clean: boolean;
  /** Relative paths that contained the body or a memory Markdown body. */
  readonly leaks: readonly string[];
  readonly scanned_files: number;
  readonly truncated: boolean;
}

const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".cache"]);

/**
 * Bounded scan of the fixture tree. It looks for the exact Memory body and for
 * any `memory/md` Markdown body, which is where project-scoped Memory would be
 * written. The scan is deliberately content-based: a renamed copy still leaks.
 */
export function auditProjectTree(projectRoot: string, memoryContent: string, options: { maxFiles?: number; maxBytes?: number } = {}): ProjectTreeAudit {
  const maxFiles = options.maxFiles ?? 4_000;
  const maxBytes = options.maxBytes ?? 2_000_000;
  const digest = contentDigest(memoryContent);
  const leaks: string[] = [];
  let scanned = 0;
  let truncated = false;
  const visit = (directory: string, relative: string): void => {
    if (truncated) return;
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        visit(absolute, nextRelative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (scanned >= maxFiles) { truncated = true; return; }
      scanned += 1;
      const isMemoryMarkdown = /(?:^|\/)memory\/(?:md\/[^/]+\.md|memory\.md)$/u.test(nextRelative);
      let text = "";
      try {
        if (statSync(absolute).size <= maxBytes) text = readFileSync(absolute, "utf8");
      } catch { /* Unreadable files cannot be judged; they are not counted as leaks. */ }
      if (isMemoryMarkdown || text.includes(memoryContent) || text.includes(digest)) leaks.push(nextRelative);
    }
  };
  visit(projectRoot, "");
  return { clean: leaks.length === 0 && !truncated, leaks, scanned_files: scanned, truncated };
}

export interface HookTraceSnapshot {
  readonly request_ids: ReadonlySet<string>;
  /** Number of capture lines already present before the run. */
  readonly capture_lines: number;
}

function lineCount(path: string): number {
  try {
    if (!existsSync(path)) return 0;
    return readFileSync(path, "utf8").split(/\r?\n/u).filter(Boolean).length;
  } catch { return 0; }
}

/** Capture the set of Hook requests already present before a run. */
export function snapshotHookTrace(dataDir: string): HookTraceSnapshot {
  const ids = new Set<string>();
  const directory = join(dataDir, "trace", "hook-runtime", "v1");
  if (!existsSync(directory)) return { request_ids: ids, capture_lines: lineCount(join(dataDir, "hook-capture.jsonl")) };
  let files: string[] = [];
  try { files = readdirSync(directory).filter(name => name.endsWith(".jsonl")); } catch { return { request_ids: ids, capture_lines: lineCount(join(dataDir, "hook-capture.jsonl")) }; }
  for (const name of files) {
    try {
      for (const line of readFileSync(join(directory, name), "utf8").trim().split(/\r?\n/u)) {
        if (!line) continue;
        const record = JSON.parse(line) as { request_id?: string };
        if (typeof record.request_id === "string") ids.add(record.request_id);
      }
    } catch { /* A partial trace is still usable for the records it has. */ }
  }
  return { request_ids: ids, capture_lines: lineCount(join(dataDir, "hook-capture.jsonl")) };
}

export interface PromptTurn {
  readonly session_id: string | null;
  readonly turn_id: string;
}

/**
 * Select receipts created by this prompt turn. A receipt without a matching
 * `host_turn` cannot prove that this prompt produced it, so it is excluded.
 */
export function turnReceiptIds(databaseFile: string, before: ReadonlySet<string>, turn: PromptTurn | null): string[] {
  if (!turn) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databaseFile, { readOnly: true });
    const rows = db.prepare("SELECT id, payload_json FROM records WHERE kind = ? ORDER BY updated_at DESC LIMIT 50")
      .all("context_resolution_receipt") as Array<{ id: string; payload_json: string }>;
    return rows.filter(row => {
      if (before.has(String(row.id))) return false;
      try {
        const payload = JSON.parse(row.payload_json) as { host_turn?: { session_id?: unknown; turn_id?: unknown } };
        const hostTurn = payload.host_turn;
        return hostTurn?.turn_id === turn.turn_id
          && (turn.session_id === null || hostTurn.session_id === turn.session_id);
      } catch { return false; }
    }).map(row => String(row.id));
  } catch { return []; }
  finally { db?.close(); }
}

export interface PromptInjectionEvidence {
  /** Hook duration in milliseconds, or null when no finished record exists. */
  readonly duration_ms: number | null;
  readonly handler_ms: number | null;
  readonly service_open_ms: number | null;
  /** True when the Hook finished (rather than being killed or timing out). */
  readonly completed: boolean;
  /** True when the same turn's UserPromptSubmit stdout carried the seeded digest. */
  readonly injected: boolean;
  readonly injected_digests: readonly string[];
  /** True when the watchdog, not the Host, ended the Hook. */
  readonly timed_out: boolean;
  /** "unknown" means no turn identity was recorded; injection must not count. */
  readonly attribution: "turn" | "unknown";
  /** The prompt turn this evidence belongs to, when attributable. */
  readonly turn: PromptTurn | null;
}

interface CaptureEntry {
  readonly at?: string;
  readonly pid?: number;
  readonly stream?: string;
  readonly text?: string;
}

function captureEntries(dataDir: string, afterLines: number): CaptureEntry[] {
  const capturePath = join(dataDir, "hook-capture.jsonl");
  if (!existsSync(capturePath)) return [];
  try {
    const lines = readFileSync(capturePath, "utf8").split(/\r?\n/u).filter(Boolean);
    const start = lines.length >= afterLines ? afterLines : 0;
    return lines.slice(start).flatMap(line => {
      try { return [JSON.parse(line) as CaptureEntry]; } catch { return []; }
    });
  } catch { return []; }
}

function turnHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hookTurn(payload: Record<string, unknown>): PromptTurn | null {
  if (payload.hook_event_name !== "UserPromptSubmit") return null;
  const turn = typeof payload.turn_id === "string" && payload.turn_id ? payload.turn_id
    : typeof payload.prompt_id === "string" && payload.prompt_id ? payload.prompt_id : null;
  if (!turn) return null;
  return { session_id: typeof payload.session_id === "string" ? payload.session_id : null, turn_id: turn };
}

/**
 * Read the injection evidence for one run.
 *
 * `completed` comes from the Hook's own `finished` record for the *same*
 * UserPromptSubmit turn, so a process killed by the Host timeout is not counted
 * as a successful (slow) injection. `injected` comes from that turn's captured
 * stdout only: a warm-up or earlier run can never make a later turn look
 * injected. Only content digests are matched, so no body is persisted.
 */
export function promptInjectionEvidence(dataDir: string, before: HookTraceSnapshot, expectedDigest: string | null): PromptInjectionEvidence {
  const directory = join(dataDir, "trace", "hook-runtime", "v1");
  const fresh: Array<Record<string, unknown>> = [];
  if (existsSync(directory)) {
    let files: string[] = [];
    try { files = readdirSync(directory).filter(name => name.endsWith(".jsonl")); } catch { files = []; }
    for (const name of files) {
      try {
        for (const line of readFileSync(join(directory, name), "utf8").trim().split(/\r?\n/u)) {
          if (!line) continue;
          const record = JSON.parse(line) as Record<string, unknown>;
          if (typeof record.request_id === "string" && !before.request_ids.has(record.request_id)) fresh.push(record);
        }
      } catch { /* Ignore a partially written shard. */ }
    }
  }
  const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
  const started = fresh.filter(record => record.phase === "started" && record.event === "UserPromptSubmit")
    .sort((left, right) => String(left.started_at ?? "").localeCompare(String(right.started_at ?? "")))
    .at(-1);
  const expectedTurnHash = typeof started?.turn_hash === "string" ? started.turn_hash : null;
  const finished = expectedTurnHash === null ? undefined
    : fresh.filter(record => record.phase === "finished" && record.event === "UserPromptSubmit"
      && record.request_id === started?.request_id && record.turn_hash === expectedTurnHash).at(-1);

  // Attribute capture entries to the same turn: the stdin payload carries the
  // Host turn/prompt id and its pid identifies that Hook process's stdout.
  const entries = captureEntries(dataDir, before.capture_lines);
  let turn: PromptTurn | null = null;
  let submittedAt: string | null = null;
  let turnPid: number | undefined;
  for (const entry of entries) {
    if (entry.stream !== "stdin" || typeof entry.text !== "string") continue;
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(entry.text) as Record<string, unknown>; } catch { continue; }
    const candidate = hookTurn(payload);
    if (!candidate || turnHash(candidate.turn_id) !== expectedTurnHash) continue;
    turn = candidate;
    submittedAt = entry.at ?? null;
    turnPid = entry.pid;
  }

  const digests = new Set<string>();
  if (turn !== null) {
    for (const entry of entries) {
      if (entry.stream !== "stdout" || typeof entry.text !== "string") continue;
      if (turnPid !== undefined && entry.pid !== turnPid) continue;
      if (submittedAt !== null && entry.at !== undefined && entry.at < submittedAt) continue;
      for (const match of entry.text.matchAll(/sha256:[a-f0-9]{64}/gu)) digests.add(match[0]);
    }
  }

  const attributed = turn !== null && expectedTurnHash !== null;
  return {
    duration_ms: number(finished?.duration_ms),
    handler_ms: number(finished?.handler_ms),
    service_open_ms: number(finished?.service_open_ms),
    completed: attributed && finished !== undefined && finished.outcome !== "failed",
    injected: attributed && expectedDigest !== null && digests.has(expectedDigest),
    injected_digests: [...digests],
    timed_out: finished?.error_code === "HOOK_WATCHDOG_TIMEOUT",
    attribution: attributed ? "turn" : "unknown",
    turn,
  };
}
