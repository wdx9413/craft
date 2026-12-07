import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approveDatasecValue, keepDatasecRedacted, listDatasecReview } from "../core/datasec-review.ts";
import { handleHook } from "@craft/capability-datasec/hook";
import { DEFAULT_RULES } from "@craft/capability-datasec/rules";
import { spawnSync } from "node:child_process";

const PHONE = ["138", "1234", "5678"].join("");

function root(): string {
  return mkdtempSync(join(tmpdir(), "craft-datasec-review-"));
}

test("ask-mode hits appear in review with a masked preview and no raw value", () => {
  const directory = root();
  try {
    const email = ["user", "example.com"].join(String.fromCharCode(64));
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "s-1", tool_response: { stdout: `${PHONE} ${email}` } },
      directory, DEFAULT_RULES, "ask");
    const review = listDatasecReview(directory);
    assert.equal(review.log_present, true);
    // Email is only partially masked and never mapped, so it is not a reviewable item.
    assert.equal(review.items.length, 1);
    const [item] = review.items;
    assert.equal(item.rule, "phone");
    assert.equal(item.host, "claude");
    assert.match(item.session_hash, /^[a-f0-9]{64}$/u);
    assert.equal(item.approved, false);
    assert.ok(item.preview !== null && !item.preview.includes(PHONE), "preview is masked");
    assert(!JSON.stringify(review).includes(PHONE));
    assert(!JSON.stringify(review).includes(email));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("approving a hit releases the raw value for later calls in that session only", () => {
  const directory = root();
  try {
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "s-1", tool_response: { stdout: PHONE } },
      directory, DEFAULT_RULES, "ask");
    const [item] = listDatasecReview(directory).items;
    approveDatasecValue(item, directory);
    assert.equal(listDatasecReview(directory).items[0].approved, true);
    assert.deepEqual(handleHook("claude", "PostToolUse",
      { hook_event_name: "PostToolUse", session_id: "s-1", tool_response: { stdout: PHONE } }, directory, DEFAULT_RULES, "ask"), {});
    // Another session keeps redacting.
    const other = handleHook("claude", "PostToolUse",
      { hook_event_name: "PostToolUse", session_id: "s-2", tool_response: { stdout: PHONE } }, directory, DEFAULT_RULES, "ask") as Record<string, any>;
    assert.match(other.systemMessage, /craft datasec review/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("keeping a value redacted records the decision without approving it", () => {
  const directory = root();
  try {
    handleHook("codex", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "s-1", tool_response: { stdout: PHONE } },
      directory, DEFAULT_RULES, "ask");
    const [item] = listDatasecReview(directory).items;
    assert.deepEqual(keepDatasecRedacted(item, directory), { approved: false, rule: "phone", digest: item.digest });
    const decisions = readFileSync(join(directory, "review-decisions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].decision, "redact");
    assert.equal(decisions[0].host, "codex");
    assert(!JSON.stringify(decisions).includes(PHONE));
    assert.equal(listDatasecReview(directory).items[0].approved, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a missing log lists nothing instead of failing", () => {
  const directory = root();
  try {
    assert.deepEqual(listDatasecReview(directory), { root: directory, items: [], log_present: false });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function cli(directory: string, args: string[], input?: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "../core/cli.ts"), "datasec", ...args], {
    encoding: "utf8", input, env: { ...process.env, CRAFT_DATASEC_DIR: directory, CRAFT_DATASEC_MODE: undefined },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("the datasec review CLI lists, approves, keeps and rejects bad indices", () => {
  const directory = root();
  try {
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "cli", tool_response: { stdout: PHONE } },
      directory, DEFAULT_RULES, "ask");

    const emptyRoot = mkdtempSync(join(tmpdir(), "craft-datasec-cli-empty-"));
    try {
      const empty = cli(emptyRoot, ["review"]);
      assert.equal(empty.status, 0);
      assert.match(empty.stdout, /没有待复核/u);
    } finally { rmSync(emptyRoot, { recursive: true, force: true }); }

    const listed = cli(directory, ["review"]);
    assert.equal(listed.status, 0);
    assert.match(listed.stdout, /1 项待复核/u);
    assert.match(listed.stdout, /预览=13\*+78/u);
    assert(!listed.stdout.includes(PHONE));

    const kept = cli(directory, ["review", "--keep", "0"]);
    assert.equal(kept.status, 0);
    assert.match(kept.stdout, /"action": "keep_redacted"/u);
    assert.match(cli(directory, ["review"]).stdout, /已保持脱敏/u);

    const approved = cli(directory, ["review", "--approve", "0"]);
    assert.equal(approved.status, 0);
    assert.match(approved.stdout, /"action": "release_raw"/u);
    assert.match(cli(directory, ["review"]).stdout, /已放行原文/u);

    const bad = cli(directory, ["review", "--approve", "99"]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /valid item index/u);

    const status = cli(directory, ["status"]);
    assert.equal(status.status, 0);
    const parsed = JSON.parse(status.stdout) as { mode: string; enabled_rules: string[]; state_dir: string };
    assert.equal(parsed.mode, "silent");
    assert.deepEqual(parsed.enabled_rules, ["phone", "email"]);
    assert.equal(parsed.state_dir, directory);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("the datasec review CLI explains a swept session instead of failing silently", () => {
  const directory = root();
  try {
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "swept", tool_response: { stdout: PHONE } },
      directory, DEFAULT_RULES, "ask");
    handleHook("claude", "SessionEnd", { hook_event_name: "SessionEnd", session_id: "swept" }, directory);
    const result = cli(directory, ["review", "--approve", "0"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /本地状态已清理/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("interactive review applies r and k to successive hits from a piped stdin", () => {
  const directory = root();
  try {
    const other = ["139", "8765", "4321"].join("");
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "int", tool_response: { stdout: PHONE } },
      directory, DEFAULT_RULES, "ask");
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "int", tool_response: { stdout: other } },
      directory, DEFAULT_RULES, "ask");
    const result = cli(directory, ["review", "--interactive"], "r\nk\n");
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout.slice(result.stdout.lastIndexOf('{\n  "applied"')));
    assert.deepEqual(summary.applied, [{ index: 0, action: "release_raw" }, { index: 1, action: "keep_redacted" }]);
    const listed = cli(directory, ["review"]).stdout;
    assert.match(listed, /已放行原文/u);
    assert.match(listed, /已保持脱敏/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a swept session is reported as unavailable and cannot be approved by index", () => {
  const directory = root();
  try {
    handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "gone", tool_response: { stdout: PHONE } },
      directory, DEFAULT_RULES, "ask");
    handleHook("claude", "SessionEnd", { hook_event_name: "SessionEnd", session_id: "gone" }, directory);
    const review = listDatasecReview(directory);
    assert.equal(review.items.length, 1);
    assert.equal(review.items[0].session_available, false);
    assert.match(cli(directory, ["review"]).stdout, /会话已结束/u);
    const refused = cli(directory, ["review", "--approve", "0"]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /本地状态已清理/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
