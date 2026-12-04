import { codexTaskGoalDigest } from "./codex-task-prose.ts";
import { stableDigest } from "./digest.ts";
import type { CraftPaths } from "./infrastructure/paths.ts";
import { SupervisorClient } from "./infrastructure/supervisor-client.ts";

export function interactionLearningStatusKey(scope: string, generation: string, taskGoalDigest: unknown) {
  if (typeof taskGoalDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(taskGoalDigest)) return null;
  return { session_key: `learning--${stableDigest(scope).slice(7)}`, key: `stage:${stableDigest({ generation, taskGoalDigest }).slice(7)}` };
}

export async function interactionLearningIsActive(paths: CraftPaths, scope: string, generation: string, query: string, timeoutMs: number) {
  const key = interactionLearningStatusKey(scope, generation, codexTaskGoalDigest(query));
  if (!key || timeoutMs <= 0) return false;
  try {
    const status = await new SupervisorClient(paths).call("POST", "/context/get", key, Math.min(50, timeoutMs));
    return status.status === "available";
  } catch { return false; }
}
