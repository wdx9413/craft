import assert from "node:assert/strict";
import test from "node:test";
import {
  createHookWatchdog,
  hookHostBudgetMs,
  hookWatchdogDefaultMs,
  hookWatchdogMs,
  HOOK_WATCHDOG_CEILING_MS,
  HOOK_WATCHDOG_FLOOR_MS,
  HOOK_WATCHDOG_HOST_BUDGET_MS,
  HOOK_WATCHDOG_PRE_READ_MS,
} from "../core/interfaces/hook-watchdog.ts";

test("hook watchdog stays inside every host manifest timeout", () => {
  for (const host of ["codex", "claude"] as const) {
    for (const [event, hostTimeout] of Object.entries(HOOK_WATCHDOG_HOST_BUDGET_MS[host])) {
      assert.equal(hookHostBudgetMs(host, event), hostTimeout);
      const budget = hookWatchdogMs(event, {}, host);
      assert.ok(budget >= HOOK_WATCHDOG_FLOOR_MS, `${host}/${event} default must be usable`);
      assert.ok(budget < hostTimeout, `${host}/${event} default ${budget} must be below host timeout ${hostTimeout}`);
      const overridden = hookWatchdogMs(event, { CRAFT_HOOK_WATCHDOG_MS: "999999" }, host);
      assert.ok(overridden >= HOOK_WATCHDOG_FLOOR_MS, `${host}/${event} override must be usable`);
      assert.ok(overridden < hostTimeout, `${host}/${event} override ${overridden} must be below host timeout ${hostTimeout}`);
    }
  }
  assert.ok(HOOK_WATCHDOG_PRE_READ_MS < Math.min(...Object.values(HOOK_WATCHDOG_HOST_BUDGET_MS.codex)));
});

test("defaults keep a safety margin and are host-aware", () => {
  assert.equal(hookWatchdogDefaultMs("claude", "SessionStart"), 9_000);
  assert.equal(hookWatchdogDefaultMs("codex", "SessionStart"), 9_000);
  assert.equal(hookWatchdogDefaultMs("claude", "UserPromptSubmit"), 19_000);
  assert.equal(hookWatchdogDefaultMs("codex", "PostToolUse"), 9_000);
});

test("an explicit CRAFT_HOOK_WATCHDOG_MS cannot outlive the host budget", () => {
  // The override is clamped to host deadline minus the safety margin.
  assert.equal(hookWatchdogMs("UserPromptSubmit", { CRAFT_HOOK_WATCHDOG_MS: "60000" }), 19_000);
  assert.equal(hookWatchdogMs("PostToolUse", { CRAFT_HOOK_WATCHDOG_MS: "9000" }), 9_000);
  assert.equal(hookWatchdogMs("PreCompact", { CRAFT_HOOK_WATCHDOG_MS: "999999" }), 9_000);
  // A value below the floor is ignored rather than making the Hook fail instantly.
  assert.equal(hookWatchdogMs("UserPromptSubmit", { CRAFT_HOOK_WATCHDOG_MS: "100" }), 19_000);
  // A malformed value falls back to the default instead of disabling the guard.
  assert.equal(hookWatchdogMs("UserPromptSubmit", { CRAFT_HOOK_WATCHDOG_MS: "soon" }), 19_000);
  assert.equal(hookWatchdogMs("UserPromptSubmit", { CRAFT_HOOK_WATCHDOG_MS: "" }), 19_000);
  assert.equal(HOOK_WATCHDOG_CEILING_MS, 2_999);
});

test("an unknown event falls back to the fail-fast floor", () => {
  assert.equal(hookWatchdogMs("SomethingNew", {}), HOOK_WATCHDOG_FLOOR_MS);
  assert.equal(hookWatchdogMs("SomethingNew", { CRAFT_HOOK_WATCHDOG_MS: "999999" }), HOOK_WATCHDOG_CEILING_MS);
});

test("createHookWatchdog fires once at the armed event budget and can be cancelled", () => {
  let clock = 0;
  const scheduled: Array<{ callback: () => void; delay: number }> = [];
  const timeouts: number[] = [];
  const watchdog = createHookWatchdog({
    now: () => clock,
    schedule: (callback, delay) => { scheduled.push({ callback, delay }); return scheduled.length; },
    cancelSchedule: () => {},
    onTimeout: budget => timeouts.push(budget),
  });

  watchdog.armPreRead();
  assert.equal(scheduled.at(-1)?.delay, HOOK_WATCHDOG_PRE_READ_MS);
  clock = 1_000;
  watchdog.arm("UserPromptSubmit", "codex");
  assert.equal(scheduled.at(-1)?.delay, 18_000);
  // An earlier timer that somehow still runs must not fire after re-arming.
  scheduled[0]!.callback();
  assert.equal(timeouts.length, 0);
  scheduled[1]!.callback();
  assert.deepEqual(timeouts, [19_000]);
  // A second fire is ignored.
  scheduled[1]!.callback();
  assert.deepEqual(timeouts, [19_000]);
  const cancelled = createHookWatchdog({
    now: () => clock,
    schedule: (callback, delayMs) => { scheduled.push({ callback, delay: delayMs }); return scheduled.length; },
    cancelSchedule: () => {},
    onTimeout: budget => timeouts.push(budget),
  });
  cancelled.arm("Stop");
  cancelled.cancel();
  scheduled.at(-1)!.callback();
  assert.deepEqual(timeouts, [19_000]);
});
