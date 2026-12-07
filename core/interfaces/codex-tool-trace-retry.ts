import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { operationErrorCode } from "craft-common-log/operation";

type Event = Record<string, unknown>;
type Capture = (event: Event) => Event;
const SAFE = /^[A-Za-z0-9._:-]{1,128}$/u;
const PROJECT = /^project:[a-f0-9]{64}$/u;
const CAPACITY = 1024;
const ENQUEUE_BUSY_TIMEOUT_MS = 50;
const BATCH_LEASE_MS = 5_000;

function checkpoint(db: DatabaseSync): boolean {
  try { return Number(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy ?? 1) === 0; }
  catch { return false; }
}

function databasePath(root: string, scope: string, create: boolean): string | null {
  if (!PROJECT.test(scope)) throw new Error("InvalidProjectScope");
  const directory = join(root, "project", createHash("sha256").update(scope.slice(8)).digest("hex"), "trace", "tool-retry");
  let parent = root;
  for (const segment of ["project", createHash("sha256").update(scope.slice(8)).digest("hex"), "trace", "tool-retry"]) {
    parent = join(parent, segment);
    if (!existsSync(parent)) {
      if (!create) return null;
      try { mkdirSync(parent, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("UnsafeRetryDirectory");
  }
  const file = join(directory, "queue.db");
  if (!existsSync(file) && !create) return null;
  if (existsSync(file)) { const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("UnsafeRetryDatabase"); }
  return file;
}

function open(root: string, scope: string, create: boolean, busyMs = 50): DatabaseSync | null {
  const path = databasePath(root, scope, create);
  if (!path) return null;
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=${busyMs}; PRAGMA secure_delete=ON`);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retry'").get()) {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS retry(id TEXT PRIMARY KEY, event TEXT NOT NULL, created_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL, attempts INTEGER NOT NULL, host_lease_until INTEGER NOT NULL, host_pid INTEGER NOT NULL)");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stop_intent'").get()) {
      db.exec("CREATE TABLE IF NOT EXISTS stop_intent(id TEXT PRIMARY KEY, event TEXT NOT NULL, created_at INTEGER NOT NULL, recover_after INTEGER NOT NULL, expires_at INTEGER NOT NULL, host_pid INTEGER NOT NULL)");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retirement'").get()) {
      db.exec("CREATE TABLE IF NOT EXISTS retirement(reason TEXT PRIMARY KEY, count INTEGER NOT NULL, last_at INTEGER NOT NULL)");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closed_turn'").get()) {
      db.exec("CREATE TABLE IF NOT EXISTS closed_turn(session_id TEXT NOT NULL, turn_id TEXT NOT NULL, closed_at INTEGER NOT NULL, PRIMARY KEY(session_id,turn_id))");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retry_batch_lock'").get()) {
      db.exec("CREATE TABLE IF NOT EXISTS retry_batch_lock(id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, host_pid INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

export function writeStopIntent(root: string, scope: string, event: Event, now = Date.now()): Event {
  if (!PROJECT.test(scope) || ![event.id, event.session_id, event.turn_id, event.trace_id, event.task_id].every(value => typeof value === "string" && SAFE.test(value))) return { status: "rejected" };
  const sessionHost = event.session_host === "claude" ? "claude" : event.session_host === "codex" ? "codex" : null;
  const body = JSON.stringify({ id: event.id, session_id: event.session_id, turn_id: event.turn_id, trace_id: event.trace_id,
    task_id: event.task_id, ...(sessionHost ? { session_host: sessionHost } : {}) });
  const db = open(root, scope, true)!;
  try {
    db.exec("BEGIN IMMEDIATE");
    const previous = db.prepare("SELECT event,host_pid FROM stop_intent WHERE id=?").get(String(event.id)) as { event: string; host_pid: number } | undefined;
    if (previous) {
      if (previous.event !== body) { db.exec("COMMIT"); return { status: "identity_conflict" }; }
      if (previous.host_pid !== process.pid && isProcessAlive(previous.host_pid)) { db.exec("COMMIT"); return { status: "host_still_active" }; }
      db.prepare("UPDATE stop_intent SET host_pid=?,recover_after=?,expires_at=? WHERE id=?").run(process.pid, now + 120_000, now + 86_400_000, String(event.id));
      db.exec("COMMIT"); return { status: "already_queued" };
    }
    if (Number(db.prepare("SELECT count(*) AS n FROM stop_intent").get()!.n) >= CAPACITY) { db.exec("COMMIT"); return { status: "queue_full" }; }
    db.prepare("INSERT INTO stop_intent VALUES(?,?,?,?,?,?)").run(String(event.id), body, now, now + 120_000, now + 86_400_000, process.pid);
    db.exec("COMMIT"); return { status: "queued" };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); }
}

export function withStopIntent(root: string, scope: string, id: string, operation: (event: Event, pendingTool: boolean, expiresAt: number) => Event, dueAt?: number): Event {
  if (!SAFE.test(id)) throw new Error("InvalidStopIdentity");
  const db = open(root, scope, false);
  if (!db) return { status: "not_found" };
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT event,expires_at,recover_after,host_pid FROM stop_intent WHERE id=?").get(id) as { event: string; expires_at: number; recover_after: number; host_pid: number } | undefined;
    if (!row) { db.exec("COMMIT"); return { status: "not_found" }; }
    if (dueAt !== undefined && (row.recover_after > dueAt || isProcessAlive(row.host_pid))) { db.exec("COMMIT"); return { status: "waiting_for_host" }; }
    const event = JSON.parse(row.event) as Event;
    if (typeof event.session_id !== "string" || typeof event.turn_id !== "string") throw new Error("InvalidStopIdentity");
    const pending = Boolean(db.prepare("SELECT 1 FROM retry WHERE json_extract(event,'$.session_id')=? AND json_extract(event,'$.turn_id')=? LIMIT 1").get(event.session_id, event.turn_id));
    const result = operation(event, pending, row.expires_at);
    if (result.action !== "remove" && result.action !== "keep" && result.action !== "retire_inactive") throw new Error("InvalidStopDecision");
    if (result.action === "retire_inactive") {
      const rows = db.prepare("SELECT host_pid FROM retry WHERE json_extract(event,'$.session_id')=? AND json_extract(event,'$.turn_id')=?").all(event.session_id, event.turn_id) as Array<{ host_pid: number }>;
      if (rows.some(row => isProcessAlive(row.host_pid))) { db.exec("COMMIT"); return { status: "host_still_active" }; }
      const removed = db.prepare("DELETE FROM retry WHERE json_extract(event,'$.session_id')=? AND json_extract(event,'$.turn_id')=?").run(event.session_id, event.turn_id).changes;
      db.prepare("INSERT INTO retirement(reason,count,last_at) VALUES('project_inactive_expired',?,?) ON CONFLICT(reason) DO UPDATE SET count=count+excluded.count,last_at=excluded.last_at").run(Number(removed) + 1, Date.now());
    }
    if (result.action === "remove" || result.action === "retire_inactive") db.prepare("DELETE FROM stop_intent WHERE id=?").run(id);
    db.exec("COMMIT");
    const cleanupPending = (result.action === "remove" || result.action === "retire_inactive") && !checkpoint(db);
    const { action: _action, ...answer } = result;
    return { ...answer, ...(cleanupPending ? { cleanup_status: "checkpoint_pending" } : {}) };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); }
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function isStorageBusy(error: unknown): boolean {
  if (operationErrorCode(error) === "STORAGE_BUSY") return true;
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const candidate = current as { errcode?: unknown; code?: unknown; cause?: unknown };
    if (candidate.errcode === 5 || candidate.errcode === 6 || candidate.code === "SQLITE_BUSY" || candidate.code === "SQLITE_LOCKED") return true;
    current = candidate.cause;
  }
  return false;
}

export function retireInactiveToolRetries(root: string, scope: string, now = Date.now()): Event {
  const db = open(root, scope, false);
  if (!db) return { status: "idle" };
  try {
    db.exec("BEGIN IMMEDIATE");
    const rows = db.prepare(`SELECT r.id,r.host_pid FROM retry r WHERE r.created_at <= ? AND NOT EXISTS
      (SELECT 1 FROM stop_intent s WHERE json_extract(s.event,'$.session_id')=json_extract(r.event,'$.session_id')
       AND json_extract(s.event,'$.turn_id')=json_extract(r.event,'$.turn_id')) ORDER BY r.created_at,r.id LIMIT 1024`).all(now - 86_400_000) as Array<{ id: string; host_pid: number }>;
    const safe = rows.filter(row => !isProcessAlive(row.host_pid)).slice(0, 16);
    for (const row of safe) db.prepare("DELETE FROM retry WHERE id=?").run(row.id);
    if (safe.length) db.prepare("INSERT INTO retirement(reason,count,last_at) VALUES('project_inactive_expired',?,?) ON CONFLICT(reason) DO UPDATE SET count=count+excluded.count,last_at=excluded.last_at").run(safe.length, now);
    db.exec("COMMIT");
    const cleanupPending = safe.length > 0 && !checkpoint(db);
    return { status: safe.length ? "retired_inactive" : "idle", retired: safe.length, ...(cleanupPending ? { cleanup_status: "checkpoint_pending" } : {}) };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); }
}

export function listDueStopIntents(root: string, scope: string, now = Date.now()): Event[] {
  const db = open(root, scope, false);
  if (!db) return [];
  try {
    const rows = db.prepare("SELECT id,host_pid FROM stop_intent WHERE recover_after <= ? ORDER BY created_at,id LIMIT 1024").all(now) as Array<{ id: string; host_pid: number }>;
    return rows.filter(row => {
      if (row.host_pid <= 0) return true;
      try { process.kill(row.host_pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    }).map(row => ({ id: row.id }));
  } finally { db.close(); }
}

export function checkpointToolTraceQueue(root: string, scope: string): Event {
  const db = open(root, scope, false);
  if (!db) return { status: "idle" };
  try { return checkpoint(db) ? { status: "idle" } : { status: "idle", cleanup_status: "checkpoint_pending" }; }
  finally { db.close(); }
}

/** Content-free operational counters for one project retry queue. */
export function toolTraceRetryQueueStats(root: string, scope: string, now = Date.now()): Event {
  const db = open(root, scope, false);
  if (!db) return { status: "available", pending: 0, due: 0, oldest_age_ms: 0, max_attempts: 0, next_due_at: null };
  try {
    const row = db.prepare(`SELECT count(*) AS pending, sum(CASE WHEN next_attempt_at<=? AND host_lease_until<=? THEN 1 ELSE 0 END) AS due,
      min(created_at) AS oldest_created_at, max(attempts) AS max_attempts, min(next_attempt_at) AS next_due_at FROM retry`).get(now, now) as Record<string, number | null>;
    return { status: "available", pending: Number(row.pending ?? 0), due: Number(row.due ?? 0),
      oldest_age_ms: row.oldest_created_at === null ? 0 : Math.max(0, now - Number(row.oldest_created_at)),
      max_attempts: Number(row.max_attempts ?? 0), next_due_at: row.next_due_at === null ? null : Number(row.next_due_at) };
  } catch { return { status: "unavailable" }; }
  finally { db.close(); }
}

export function enqueueToolTraceRetry(root: string, scope: string, input: Event, capacity = CAPACITY, hostLeaseMs = 5_000): Event {
  const sessionHost = input.session_host === "codex" || input.session_host === "claude" ? input.session_host : null;
  if (!sessionHost || input.hook_event_name !== "PostToolUse" || !PROJECT.test(scope)) return { status: "rejected" };
  for (const key of ["session_id", "turn_id", "tool_use_id", "tool_name"]) if (typeof input[key] !== "string" || !SAFE.test(input[key] as string)) return { status: "rejected" };
  const name = String(input.tool_name);
  if (!["Bash", "apply_patch", "Edit", "Write"].includes(name) && !/^mcp__[A-Za-z0-9_.-]{1,64}__[A-Za-z0-9_.-]{1,96}$/u.test(name)) return { status: "rejected" };
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > CAPACITY || !Number.isSafeInteger(hostLeaseMs) || hostLeaseMs < 0 || hostLeaseMs > 5_000) return { status: "rejected" };
  const event = { session_host: sessionHost, hook_event_name: "PostToolUse", session_id: input.session_id, turn_id: input.turn_id, tool_use_id: input.tool_use_id, tool_name: name };
  const id = createHash("sha256").update(JSON.stringify([scope, input.session_id, input.turn_id, input.tool_use_id])).digest("hex");
  const deadline = performance.now() + ENQUEUE_BUSY_TIMEOUT_MS;
  let db: DatabaseSync | null = null;
  let transactionOpen = false;
  try { for (;;) {
    try {
      const busyMs = Math.max(0, Math.min(5, Math.floor(deadline - performance.now())));
      if (db) db.exec(`PRAGMA busy_timeout=${busyMs}`);
      else db = open(root, scope, true, busyMs)!;
      db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const previous = db.prepare("SELECT event FROM retry WHERE id=?").get(id) as { event: string } | undefined;
      if (previous) {
        const prior = JSON.parse(previous.event) as Event;
        const matches = Object.entries(event).every(([key, value]) => prior[key] === value);
        db.exec("COMMIT"); return { status: matches ? "already_queued" : "identity_conflict" };
      }
      if (db.prepare("SELECT 1 FROM closed_turn WHERE session_id=? AND turn_id=?").get(String(event.session_id), String(event.turn_id))) {
        db.exec("COMMIT"); return { status: "trace_terminal", reason_code: "trace_terminal", retryable: false };
      }
      if (Number(db.prepare("SELECT count(*) AS n FROM retry").get()!.n) >= capacity) { db.exec("COMMIT"); return { status: "queue_full" }; }
      const now = Date.now();
      db.prepare("INSERT INTO retry VALUES(?,?,?,?,?,?,?)").run(id, JSON.stringify({ ...event, _generation: randomUUID() }), now, 0, 0, now + hostLeaseMs, hostLeaseMs > 0 ? process.pid : 0);
      db.exec("COMMIT");
      return { status: "queued" };
    } catch (error) {
      if (transactionOpen && db) {
        try { db.exec("ROLLBACK"); }
        catch { db.close(); db = null; }
        transactionOpen = false;
      }
      const sqlite = error as { code?: unknown; errcode?: unknown };
      const remaining = deadline - performance.now();
      if (sqlite?.code !== "ERR_SQLITE_ERROR" || typeof sqlite.errcode !== "number" || (sqlite.errcode & 0xff) !== 5) throw error;
      if (remaining <= 0) return { status: "busy", reason_code: "storage_busy", retryable: true, busy_timeout_ms: ENQUEUE_BUSY_TIMEOUT_MS };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(remaining, 1 + Math.random() * 3));
    }
  } } finally { db?.close(); }
}

function processRetry(root: string, scope: string, capture: Capture, exactId?: string): Event {
  const db = open(root, scope, false);
  if (!db) return { status: "idle" };
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = (exactId
      ? db.prepare("SELECT id,event,attempts,host_pid FROM retry WHERE id=?").get(exactId)
      : db.prepare("SELECT id,event,attempts,host_pid FROM retry WHERE next_attempt_at <= ? AND host_lease_until <= ? ORDER BY created_at,id LIMIT 1").get(Date.now(), Date.now())) as { id: string; event: string; attempts: number; host_pid: number } | undefined;
    if (!row) { db.exec("COMMIT"); return checkpoint(db) ? { status: "idle" } : { status: "idle", cleanup_status: "checkpoint_pending" }; }
    const event = JSON.parse(row.event) as Event;
    if (!exactId && row.host_pid > 0 && !(row.host_pid === process.pid && typeof event._capture === "string")) {
      let alive = true;
      try { process.kill(row.host_pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
      if (alive) {
        db.prepare("UPDATE retry SET next_attempt_at=? WHERE id=?").run(Date.now() + 1_000, row.id);
        db.exec("COMMIT"); return { status: "waiting", reason_code: "host_still_active" };
      }
    }
    if (typeof event._capture === "string" && row.host_pid !== process.pid && isProcessAlive(row.host_pid)) {
      db.exec("COMMIT"); return { status: "waiting", reason_code: "capture_in_progress" };
    }
    const claimedEvent = JSON.stringify({ ...event, _capture: randomUUID() });
    const claimedAt = Date.now();
    db.prepare("UPDATE retry SET event=?,host_pid=?,host_lease_until=?,next_attempt_at=? WHERE id=?")
      .run(claimedEvent, process.pid, claimedAt + 5_000, claimedAt + 5_000, row.id);
    db.exec("COMMIT");
    const { _generation: _ignoredGeneration, _capture: _ignoredCapture, ...safeEvent } = event;
    let result: Event;
    let unexpectedError: unknown;
    let hasUnexpectedError = false;
    try { result = capture(safeEvent); }
    catch (error) {
      if (exactId && !isStorageBusy(error)) { unexpectedError = error; hasUnexpectedError = true; }
      result = { status: "waiting", reason_code: "capture_unavailable" };
    }
    db.exec("BEGIN IMMEDIATE");
    if (result.status === "rejected" && result.reason_code === "trace_terminal") {
      const deleted = db.prepare("DELETE FROM retry WHERE id=? AND event=?").run(row.id, claimedEvent).changes;
      if (Number(deleted) === 1) {
        db.prepare("INSERT INTO retirement(reason,count,last_at) VALUES('terminal_already_closed',1,?) ON CONFLICT(reason) DO UPDATE SET count=count+1,last_at=excluded.last_at").run(Date.now());
        db.exec("CREATE TABLE IF NOT EXISTS terminal_retirement(id INTEGER PRIMARY KEY CHECK(id=1), session_digest TEXT NOT NULL, turn_digest TEXT NOT NULL, event_digest TEXT NOT NULL, last_at INTEGER NOT NULL)");
        const digest = (value: unknown) => createHash("sha256").update(String(value)).digest("hex");
        db.prepare("INSERT INTO terminal_retirement VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET session_digest=excluded.session_digest,turn_digest=excluded.turn_digest,event_digest=excluded.event_digest,last_at=excluded.last_at")
          .run(digest(event.session_id), digest(event.turn_id), digest(event.tool_use_id), Date.now());
      }
      db.exec("COMMIT");
      if (Number(deleted) !== 1) return { status: "waiting", reason_code: "capture_superseded" };
      const cleanupPending = !checkpoint(db);
      return { status: "rejected", reason_code: "trace_terminal", retry_disposition: "retired_terminal", ...(cleanupPending ? { cleanup_status: "checkpoint_pending" } : {}) };
    }
    if (result.status !== "captured") {
      const attempts = Math.min(row.attempts + 1, 10);
      const changed = db.prepare("UPDATE retry SET attempts=?,next_attempt_at=?,host_lease_until=0,host_pid=0 WHERE id=? AND event=?")
        .run(attempts, Date.now() + Math.min(300_000, 1_000 * 2 ** attempts), row.id, claimedEvent).changes;
      db.exec("COMMIT");
      if (hasUnexpectedError) throw unexpectedError;
      if (Number(changed) !== 1) return { status: "waiting", reason_code: "capture_superseded" };
      return { status: "waiting", reason_code: result.reason_code, attempts };
    }
    const deleted = db.prepare("DELETE FROM retry WHERE id=? AND event=?").run(row.id, claimedEvent).changes;
    db.exec("COMMIT");
    if (Number(deleted) !== 1) return { status: "waiting", reason_code: "capture_superseded" };
    const cleanupPending = !checkpoint(db);
    return { ...(exactId ? { ...result, status: "captured" } : { status: "replayed_degraded_unknown", reason_code: "native_completion_not_revalidated" }),
      ...(cleanupPending ? { cleanup_status: "checkpoint_pending" } : {}) };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); }
}

export function processToolTraceRetry(root: string, scope: string, capture: Capture): Event {
  return processRetry(root, scope, capture);
}

/** Consume a bounded batch of due retries without exposing queued event contents. */
export function processToolTraceRetryBatch(root: string, scope: string, capture: Capture, limit = 4): Event {
  const boundedLimit = Number.isSafeInteger(limit) ? Math.max(0, Math.min(16, limit)) : 4;
  if (!boundedLimit) return { status: "idle", processed: 0 };
  const token = randomUUID();
  const lock = open(root, scope, true);
  if (!lock) return { status: "idle", processed: 0 };
  try {
    lock.exec("BEGIN IMMEDIATE");
    const prior = lock.prepare("SELECT token,host_pid,expires_at FROM retry_batch_lock WHERE id=1").get() as { token: string; host_pid: number; expires_at: number } | undefined;
    if (prior && prior.expires_at > Date.now() && isProcessAlive(prior.host_pid)) {
      lock.exec("COMMIT");
      return { status: "busy", processed: 0 };
    }
    lock.prepare("INSERT INTO retry_batch_lock(id,token,host_pid,expires_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,host_pid=excluded.host_pid,expires_at=excluded.expires_at")
      .run(token, process.pid, Date.now() + BATCH_LEASE_MS);
    lock.exec("COMMIT");
  } catch (error) {
    try { lock.exec("ROLLBACK"); } catch {}
    throw error;
  } finally { lock.close(); }
  let processed = 0;
  try {
    for (let i = 0; i < boundedLimit; i++) {
      const lease = open(root, scope, false);
      if (!lease) break;
      let owned = false;
      try {
        lease.exec("BEGIN IMMEDIATE");
        const changed = lease.prepare("UPDATE retry_batch_lock SET expires_at=? WHERE id=1 AND token=? AND host_pid=?")
          .run(Date.now() + BATCH_LEASE_MS, token, process.pid).changes;
        owned = Number(changed) === 1;
        lease.exec("COMMIT");
      } catch (error) {
        try { lease.exec("ROLLBACK"); } catch {}
        throw error;
      } finally { lease.close(); }
      if (!owned) break;
      const result = processRetry(root, scope, capture);
      if (result.status === "idle") break;
      processed++;
    }
  } finally {
    const release = open(root, scope, false);
    if (release) {
      try {
        release.exec("BEGIN IMMEDIATE");
        release.prepare("DELETE FROM retry_batch_lock WHERE id=1 AND token=? AND host_pid=?").run(token, process.pid);
        release.exec("COMMIT");
      } catch { try { release.exec("ROLLBACK"); } catch {} }
      finally { release.close(); }
    }
  }
  return { status: processed ? "processed" : "idle", processed };
}

export function processExactToolTraceRetry(root: string, scope: string, input: Event, capture: Capture): Event {
  if (![input.session_id, input.turn_id, input.tool_use_id].every(value => typeof value === "string" && SAFE.test(value))) return { status: "rejected" };
  const id = createHash("sha256").update(JSON.stringify([scope, input.session_id, input.turn_id, input.tool_use_id])).digest("hex");
  return processRetry(root, scope, capture, id);
}

export function hasPendingToolTraceRetry(root: string, scope: string, sessionId: string, turnId: string): boolean {
  if (!SAFE.test(sessionId) || !SAFE.test(turnId)) throw new Error("InvalidTurnIdentity");
  const db = open(root, scope, false);
  if (!db) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM retry WHERE json_extract(event,'$.session_id')=? AND json_extract(event,'$.turn_id')=? LIMIT 1").get(sessionId, turnId));
  } finally { db.close(); }
}

/** Serialize terminal writes against new retries and retry consumption for this project. */
export function withToolTraceBarrier<T>(root: string, scope: string, sessionId: string, turnId: string, operation: () => T): { pending: boolean; value?: T } {
  if (!SAFE.test(sessionId) || !SAFE.test(turnId)) throw new Error("InvalidTurnIdentity");
  const db = open(root, scope, true)!;
  try {
    db.exec("BEGIN IMMEDIATE");
    if (db.prepare("SELECT 1 FROM retry WHERE json_extract(event,'$.session_id')=? AND json_extract(event,'$.turn_id')=? LIMIT 1").get(sessionId, turnId)) {
      db.exec("COMMIT"); return { pending: true };
    }
    const value = operation();
    db.prepare("INSERT INTO closed_turn(session_id,turn_id,closed_at) VALUES(?,?,?) ON CONFLICT(session_id,turn_id) DO UPDATE SET closed_at=excluded.closed_at")
      .run(sessionId, turnId, Date.now());
    db.exec("COMMIT");
    return { pending: false, value };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); }
}
