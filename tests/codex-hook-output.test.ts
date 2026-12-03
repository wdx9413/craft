import assert from "node:assert/strict";
import test from "node:test";
import { formatCodexHookOutput } from "../core/interfaces/codex-hook-output.ts";

test("UserPromptSubmit additional context uses Codex hookSpecificOutput schema", () => {
  assert.deepEqual(formatCodexHookOutput("UserPromptSubmit", { additionalContext: "scoped context" }), {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "scoped context" },
  });
});

test("UserPromptSubmit formatting preserves other valid fields and an existing event payload", () => {
  assert.deepEqual(formatCodexHookOutput("UserPromptSubmit", {
    decision: "allow",
    additionalContext: "scoped context",
    hookSpecificOutput: { custom: "preserved" },
  }), {
    decision: "allow",
    hookSpecificOutput: { custom: "preserved", hookEventName: "UserPromptSubmit", additionalContext: "scoped context" },
  });
});

test("UserPromptSubmit replaces malformed array event payloads", () => {
  assert.deepEqual(formatCodexHookOutput("UserPromptSubmit", {
    additionalContext: "scoped context",
    hookSpecificOutput: ["invalid"],
  }), {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "scoped context" },
  });
});

test("events without UserPromptSubmit context keep their existing output", () => {
  const output = { systemMessage: "turn ended" };
  assert.equal(formatCodexHookOutput("Stop", output), output);
  const empty = {};
  assert.equal(formatCodexHookOutput("UserPromptSubmit", empty), empty);
});

test("PostToolUse excludes internal trace capture from the host response", () => {
  assert.deepEqual(formatCodexHookOutput("PostToolUse", { trace_capture: { status: "captured" } }), {});
  assert.deepEqual(formatCodexHookOutput("PostToolUse", { systemMessage: "diagnostic", trace_capture: { status: "rejected" } }), { systemMessage: "diagnostic" });
  assert.deepEqual(formatCodexHookOutput("PostToolUse", {}), {});
});

test("Stop excludes internal capture metadata while preserving the host decision", () => {
  assert.deepEqual(formatCodexHookOutput("Stop", { decision: "block", reason: "continue recovery", trace_capture: { status: "verified" }, automatic_candidate: { ticket_id: "ticket" } }),
    { decision: "block", reason: "continue recovery" });
  assert.deepEqual(formatCodexHookOutput("Stop", { systemMessage: "guidance", trace_capture: { status: "verified" }, automatic_candidate: { status: "skipped" } }),
    { systemMessage: "guidance" });
  assert.deepEqual(formatCodexHookOutput("Stop", { trace_capture: {} }), {});
  assert.deepEqual(formatCodexHookOutput("Stop", { automatic_candidate: {} }), {});
});
