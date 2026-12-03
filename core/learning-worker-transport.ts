import { presentStorageOwners } from "./infrastructure/owned-catalog.ts";

/** Only a complete local owner set without an explicit custom MCP may use the owned client. */
export function learningWorkerUsesOwnedTransport(root: string, env: NodeJS.ProcessEnv): boolean {
  if (env.CRAFT_EXPERIENCE_MCP_COMMAND || env.CRAFT_EXPERIENCE_MCP_ARGS) return false;
  try {
    const owners = presentStorageOwners(root);
    return ["context", "experience", "runtime"].every(owner => owners.includes(owner as typeof owners[number]));
  } catch { return false; }
}
