/**
 * Host Hook time budget.
 *
 * Hosts enforce their own Hook timeouts from the manifest (for example 3s for
 * PostToolUse and 20s for UserPromptSubmit). The Craft watchdog must fire
 * *inside* that budget: if it fires after the Host has already killed the
 * child, durable diagnostics never get a `finished` record and the pilot sees
 * only an unexplained `started`.
 *
 * The previous reverse policy (30s backstop above a 20s Host timeout) caused
 * exactly that symptom. Keep a small safety margin instead, and cap explicit
 * harness overrides to the declared Host budget so `CRAFT_HOOK_WATCHDOG_MS`
 * cannot silently disable the guard.
 */

export type HookWatchdogHost = "codex" | "claude";
export type HookWatchdogEvent = "SessionStart" | "SessionEnd" | "UserPromptSubmit" | "PostToolUse" | "PostToolUseFailure" | "Stop" | "PreCompact";

/**
 * Host manifest timeouts per event. These mirror the plugin hook manifests; a
 * watchdog must stay below this table, not above it.
 *
 * PostToolUse is 10s, not 3s: pilot traces show legitimate PostToolUse calls
 * reaching 4.7s (cold service open), so a 3s ceiling silently killed them no
 * matter where the watchdog sat. A timeout is a ceiling, not a delay: warm
 * calls still finish in about a second. Stop measured 7.0s and
 * UserPromptSubmit 12.8s, both inside these ceilings.
 */
export const HOOK_WATCHDOG_HOST_BUDGET_MS: Readonly<Record<HookWatchdogHost, Readonly<Record<HookWatchdogEvent, number>>>> = {
  claude: {
    SessionStart: 10_000,
    SessionEnd: 10_000,
    UserPromptSubmit: 20_000,
    PostToolUse: 10_000,
    PostToolUseFailure: 10_000,
    Stop: 10_000,
    PreCompact: 10_000,
  },
  codex: {
    SessionStart: 10_000,
    SessionEnd: 10_000,
    UserPromptSubmit: 20_000,
    PostToolUse: 10_000,
    PostToolUseFailure: 10_000,
    Stop: 10_000,
    PreCompact: 10_000,
  },
};

/** Margin kept between the watchdog and the Host deadline. */
const HOST_MARGIN_MS = 1_000;
export const HOOK_WATCHDOG_FLOOR_MS = 250;
/** Unknown events get the shortest known Host budget, not the longest. */
export const HOOK_WATCHDOG_UNKNOWN_CAP_MS = 2_999;
export const HOOK_WATCHDOG_CEILING_MS = HOOK_WATCHDOG_UNKNOWN_CAP_MS;

/**
 * The first arm covers stdin read + parse before the event name is known. It
 * must already be inside the shortest Host timeout, but should stay tight so a
 * stuck stdin read cannot hold the Host.
 */
export const HOOK_WATCHDOG_PRE_READ_MS = 5_000;

function knownEvent(event: string): event is HookWatchdogEvent {
  return event === "SessionStart" || event === "SessionEnd" || event === "UserPromptSubmit"
    || event === "PostToolUse" || event === "PostToolUseFailure" || event === "Stop" || event === "PreCompact";
}

/** Host budget for an event; unknown events use the shortest known budget. */
export function hookHostBudgetMs(host: HookWatchdogHost, event: string): number {
  if (!knownEvent(event)) return HOOK_WATCHDOG_UNKNOWN_CAP_MS;
  return HOOK_WATCHDOG_HOST_BUDGET_MS[host][event];
}

/** Default watchdog: host deadline minus the safety margin, never below the floor. */
export function hookWatchdogDefaultMs(host: HookWatchdogHost, event: string): number {
  if (!knownEvent(event)) return HOOK_WATCHDOG_FLOOR_MS;
  return Math.max(HOOK_WATCHDOG_FLOOR_MS, HOOK_WATCHDOG_HOST_BUDGET_MS[host][event] - HOST_MARGIN_MS);
}

/**
 * Resolve the watchdog budget. An explicit env value wins only below the
 * declared Host budget; the default is per host/event and always keeps a margin.
 */
export function hookWatchdogMs(event: string, env: NodeJS.ProcessEnv = process.env, host: HookWatchdogHost = "codex"): number {
  // The override may shorten the budget, but never leave less than the safety
  // margin before the Host deadline: the timeout path still has to write its
  // own `finished` diagnostic.
  const cap = knownEvent(event)
    ? Math.max(HOOK_WATCHDOG_FLOOR_MS, HOOK_WATCHDOG_HOST_BUDGET_MS[host][event] - HOST_MARGIN_MS)
    : HOOK_WATCHDOG_UNKNOWN_CAP_MS;
  const configuredText = env.CRAFT_HOOK_WATCHDOG_MS;
  const configured = Number(configuredText);
  if (configuredText !== undefined && configuredText.trim() !== ""
    && Number.isFinite(configured) && configured >= HOOK_WATCHDOG_FLOOR_MS) {
    return Math.min(configured, cap);
  }
  return hookWatchdogDefaultMs(host, event);
}

export interface HookWatchdog {
  /** Arm the watchdog for a known Host event. */
  arm(event: string, host?: HookWatchdogHost): void;
  /** Arm the pre-read budget before the event name is known. */
  armPreRead(): void;
  /** Disarm after the Hook completed normally. */
  cancel(): void;
}

/**
 * Small timer wrapper so the Hook entrypoint and its tests share one policy.
 * The timeout callback is invoked at most once; `cancel()` wins any race.
 */
export function createHookWatchdog(options: {
  readonly onTimeout: (budgetMs: number) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => unknown;
  readonly cancelSchedule?: (handle: unknown) => void;
}): HookWatchdog {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancelSchedule = options.cancelSchedule ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const startedAt = now();
  let handle: unknown;
  let done = false;
  let generation = 0;

  const armBudget = (budget: number): void => {
    if (done) return;
    if (handle !== undefined) cancelSchedule(handle);
    const current = ++generation;
    const remaining = Math.max(1, budget - (now() - startedAt));
    handle = schedule(() => {
      // A cleared timer may still be queued (or a test may invoke a stale
      // callback); only the latest generation is allowed to fire.
      if (done || current !== generation) return;
      done = true;
      options.onTimeout(budget);
    }, remaining);
  };

  return {
    arm(event, host = "codex") { armBudget(hookWatchdogMs(event, options.env, host)); },
    armPreRead() { armBudget(HOOK_WATCHDOG_PRE_READ_MS); },
    cancel() {
      if (done) return;
      done = true;
      generation += 1;
      if (handle !== undefined) cancelSchedule(handle);
    },
  };
}
