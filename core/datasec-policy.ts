import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DEFAULT_RULES, enabledBuiltinRules, enabledRuleNames, type Rule } from "@craft/capability-datasec/rules";
import { stableDigest } from "./digest.ts";
import type { DataSecConfig, DataSecMode } from "./settings.ts";

/** One immutable description of what gets redacted and how. Every caller in Craft derives
 * its rule set from here so the plugin, the model gateway and the insight policy cannot drift
 * apart again. */
export interface DataSecPolicy {
  readonly rules: readonly Rule[];
  readonly enabled: readonly string[];
  readonly mode: DataSecMode;
  readonly digest: string;
  readonly source: "custom" | "environment" | "settings" | "default";
}

export interface DataSecPolicyInput {
  readonly datasec?: Partial<DataSecConfig>;
  readonly env?: NodeJS.ProcessEnv;
  /** Loads and validates a trusted local rule file. Injected so tests do not touch disk. */
  readonly readRuleFile?: (path: string) => readonly Rule[];
  /** Credential categories stay on for every outbound request: a leaked API key or private
   * key is worse than an over-redacted prompt, and the PII default must not disable them. */
  readonly includeCredentials?: boolean;
  /** Enable every built-in category. Used where content is persisted or summarized rather
   * than shown to the user, so broad redaction cannot hide a sender's identity. */
  readonly allRules?: boolean;
}

const CREDENTIAL_RULES = ["api_key", "password", "jwt", "private_key"] as const;

const MAX_RULE_FILE_BYTES = 256_000;
const MAX_RULE_COUNT = 100;

/** Loads a trusted local rule file. The same checks as the insight policy: absolute path,
 * no symlinks, owner-only permissions, small size, and a stable inode while reading.
 * Windows has no O_NOFOLLOW and its POSIX mode/uid are not meaningful, so the symlink check
 * falls back to lstat before opening and the mode/uid checks are skipped there. */
export function readTrustedRuleFile(path: string): readonly Rule[] {
  let fd: number | undefined;
  try {
    if (!path || !isAbsolute(path)) throw new Error("datasec rule file must be an absolute path");
    const noFollow = constants.O_NOFOLLOW;
    if (noFollow === undefined) {
      if (lstatSync(path).isSymbolicLink()) throw new Error("datasec rule file is not trusted");
    }
    fd = openSync(path, constants.O_RDONLY | (noFollow ?? 0));
    const before = fstatSync(fd);
    const posix = process.platform !== "win32";
    if (!before.isFile() || before.size < 2 || before.size > MAX_RULE_FILE_BYTES
      || posix && (before.mode & 0o022) !== 0
      || posix && typeof process.getuid === "function" && before.uid !== process.getuid()) throw new Error("datasec rule file is not trusted");
    const content = readFileSync(fd, "utf8");
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("datasec rule file changed while reading");
    const parsed: unknown = JSON.parse(content);
    if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_RULE_COUNT
      || parsed.some(rule => !rule || typeof rule !== "object" || Array.isArray(rule))) throw new Error("datasec rule file must be a non-empty array of rules");
    return parsed as Rule[];
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Rule precedence: a trusted rule file replaces everything; otherwise the environment list
 * and the settings list both add to the phone/email defaults. An invalid selection throws so
 * the caller can fail closed instead of silently scanning nothing. */
export function resolveDatasecPolicy(input: DataSecPolicyInput = {}): DataSecPolicy {
  const env = input.env ?? {};
  const readRuleFile = input.readRuleFile ?? readTrustedRuleFile;
  const mode = (input.datasec?.mode ?? "silent") as DataSecMode;
  const policy = resolveRules(input, env, readRuleFile, mode);
  if (input.allRules) return withCredentials(policy, true);
  return input.includeCredentials ? withCredentials(policy, false) : policy;
}

function resolveRules(input: DataSecPolicyInput, env: NodeJS.ProcessEnv, readRuleFile: (path: string) => readonly Rule[], mode: DataSecMode): DataSecPolicy {
  const custom = env.CRAFT_DATASEC_RULES;
  if (custom !== undefined && custom !== "") return freeze(readRuleFile(custom), mode, "custom");
  const envNames = env.CRAFT_DATASEC_ENABLE_RULES;
  if (envNames !== undefined) return freeze(enabledBuiltinRules(envNames), mode, "environment");
  const names = input.datasec?.rules ?? [];
  if (names.length) return freeze(enabledBuiltinRules(names.join(",")), mode, "settings");
  return freeze(DEFAULT_RULES, mode, "default");
}

/** Turn on the credential rules without dropping whatever the policy already enabled. */
function withCredentials(policy: DataSecPolicy, all: boolean): DataSecPolicy {
  const rules = policy.rules.map(rule => all || CREDENTIAL_RULES.includes(rule.name as typeof CREDENTIAL_RULES[number]) ? { ...rule, enabled: true } : rule);
  return freeze(rules, policy.mode, policy.source);
}

function freeze(rules: readonly Rule[], mode: DataSecMode, source: DataSecPolicy["source"]): DataSecPolicy {
  const enabled = enabledRuleNames(rules);
  if (!enabled.length) throw new Error("datasec policy enables no rules");
  return Object.freeze({ rules: Object.freeze(rules.map(rule => Object.freeze({ ...rule }))), enabled: Object.freeze(enabled), mode, source,
    digest: stableDigest({ schema: "craft.datasec-policy.v1", rules: rules.map(rule => ({ ...rule })) }) });
}
