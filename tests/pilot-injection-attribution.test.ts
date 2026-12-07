import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promptInjectionEvidence, turnReceiptIds } from "../scripts/e2e/pilot-injection.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function traceRecord(fields: Record<string, unknown>): string {
  return `${JSON.stringify(fields)}\n`;
}

function captureEntry(fields: Record<string, unknown>): string {
  return `${JSON.stringify(fields)}\n`;
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "craft-pilot-attribution-"));
}

test("injection evidence is bound to the measured prompt turn, not an earlier one", () => {
  const dataDir = workspace();
  try {
    mkdirSync(join(dataDir, "trace", "hook-runtime", "v1"), { recursive: true });
    const warmTurn = "turn-warm-up";
    const measuredTurn = "turn-measured";
    writeFileSync(join(dataDir, "trace", "hook-runtime", "v1", "aa.jsonl"),
      traceRecord({ request_id: "request-1", phase: "started", event: "UserPromptSubmit", started_at: "2026-12-06T10:00:00.000Z", turn_hash: hash(warmTurn) })
      + traceRecord({ request_id: "request-1", phase: "finished", event: "UserPromptSubmit", finished_at: "2026-12-06T10:00:01.000Z", duration_ms: 900 })
      + traceRecord({ request_id: "request-2", phase: "started", event: "UserPromptSubmit", started_at: "2026-12-06T10:01:00.000Z", turn_hash: hash(measuredTurn) })
      + traceRecord({ request_id: "request-2", phase: "finished", event: "UserPromptSubmit", finished_at: "2026-12-06T10:01:02.000Z", turn_hash: hash(measuredTurn), duration_ms: 2_000 }));
    writeFileSync(join(dataDir, "hook-capture.jsonl"),
      // The warm-up turn emitted the seeded digest; it must not leak forward.
      captureEntry({ at: "2026-12-06T10:00:00.100Z", pid: 100, stream: "stdin", text: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: warmTurn }) })
      + captureEntry({ at: "2026-12-06T10:00:01.000Z", pid: 100, stream: "stdout", text: `{"additionalContext":"${DIGEST}"}\n` })
      + captureEntry({ at: "2026-12-06T10:01:00.100Z", pid: 200, stream: "stdin", text: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: measuredTurn }) })
      + captureEntry({ at: "2026-12-06T10:01:02.000Z", pid: 200, stream: "stdout", text: "{}\n" }));

    const evidence = promptInjectionEvidence(dataDir, { request_ids: new Set(), capture_lines: 0 }, DIGEST);
    assert.equal(evidence.attribution, "turn");
    assert.equal(evidence.turn?.turn_id, measuredTurn);
    assert.equal(evidence.completed, true);
    assert.equal(evidence.duration_ms, 2_000);
    assert.equal(evidence.injected, false);
    assert.deepEqual(evidence.injected_digests, []);

    // The same measured turn does carry the digest once its stdout has it.
    writeFileSync(join(dataDir, "hook-capture.jsonl"),
      captureEntry({ at: "2026-12-06T10:01:00.100Z", pid: 200, stream: "stdin", text: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: measuredTurn }) })
      + captureEntry({ at: "2026-12-06T10:01:02.000Z", pid: 200, stream: "stdout", text: `{"additionalContext":"${DIGEST}"}\n` }));
    const injected = promptInjectionEvidence(dataDir, { request_ids: new Set(), capture_lines: 0 }, DIGEST);
    assert.equal(injected.injected, true);
    assert.deepEqual(injected.injected_digests, [DIGEST]);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("a start without a matching finish is incomplete, and a watchdog timeout is distinguishable", () => {
  const dataDir = workspace();
  try {
    mkdirSync(join(dataDir, "trace", "hook-runtime", "v1"), { recursive: true });
    const turn = "turn-killed";
    const shard = join(dataDir, "trace", "hook-runtime", "v1", "bb.jsonl");
    writeFileSync(shard, traceRecord({ request_id: "request-1", phase: "started", event: "UserPromptSubmit", started_at: "2026-12-06T10:00:00.000Z", turn_hash: hash(turn) }));
    writeFileSync(join(dataDir, "hook-capture.jsonl"),
      captureEntry({ at: "2026-12-06T10:00:00.100Z", pid: 300, stream: "stdin", text: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "session-1", turn_id: turn }) }));

    const interrupted = promptInjectionEvidence(dataDir, { request_ids: new Set(), capture_lines: 0 }, DIGEST);
    assert.equal(interrupted.attribution, "turn");
    assert.equal(interrupted.completed, false);
    assert.equal(interrupted.timed_out, false);

    writeFileSync(shard,
      traceRecord({ request_id: "request-1", phase: "started", event: "UserPromptSubmit", started_at: "2026-12-06T10:00:00.000Z", turn_hash: hash(turn) })
      + traceRecord({ request_id: "request-1", phase: "finished", event: "UserPromptSubmit", finished_at: "2026-12-06T10:00:19.000Z", turn_hash: hash(turn), outcome: "failed", error_code: "HOOK_WATCHDOG_TIMEOUT" }));
    const timedOut = promptInjectionEvidence(dataDir, { request_ids: new Set(), capture_lines: 0 }, DIGEST);
    assert.equal(timedOut.completed, false);
    assert.equal(timedOut.timed_out, true);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("receipts are selected only when their host_turn matches the measured turn", () => {
  const dataDir = workspace();
  try {
    const databaseFile = join(dataDir, "craft.db");
    const db = new DatabaseSync(databaseFile);
    db.exec("CREATE TABLE records (kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (kind, id, version))");
    const insert = db.prepare("INSERT INTO records (kind, id, version, payload_json, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)");
    const now = "2026-12-06T10:00:00.000Z";
    insert.run("context_resolution_receipt", "receipt-old", JSON.stringify({ host_turn: { host: "codex", session_id: "session-1", turn_id: "turn-old" } }), now, now);
    insert.run("context_resolution_receipt", "receipt-current", JSON.stringify({ host_turn: { host: "codex", session_id: "session-1", turn_id: "turn-current" } }), now, now);
    insert.run("context_resolution_receipt", "receipt-unbound", JSON.stringify({ memory_refs: [] }), now, now);
    db.close();

    assert.deepEqual(turnReceiptIds(databaseFile, new Set(), { session_id: "session-1", turn_id: "turn-current" }), ["receipt-current"]);
    // A receipt observed before the run is never counted again.
    assert.deepEqual(turnReceiptIds(databaseFile, new Set(["receipt-current"]), { session_id: "session-1", turn_id: "turn-current" }), []);
    // Without a turn binding no receipt is attributable.
    assert.deepEqual(turnReceiptIds(databaseFile, new Set(), null), []);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
