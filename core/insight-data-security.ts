import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { enabledBuiltinRules, Sanitizer, type Rule } from "@craft/capability-datasec/rules";
import { stableDigest } from "./digest.ts";

export interface InsightDataSecurityPolicy {
  readonly digest: string;
  allows(content: string): boolean;
}

/** Use Host DataSec built-ins and, when selected, its trusted local custom rules. */
export function loadInsightDataSecurityPolicy(env: NodeJS.ProcessEnv): InsightDataSecurityPolicy | null {
  let fd: number | undefined;
  try {
    const builtin = enabledBuiltinRules(env.CRAFT_DATASEC_ENABLE_RULES).map(rule => ({ ...rule, enabled: true }));
    const path = env.CRAFT_DATASEC_RULES;
    let custom: Rule[] = [];
    if (path !== undefined) {
      if (!path || !isAbsolute(path) || constants.O_NOFOLLOW === undefined) return null;
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const before = fstatSync(fd);
      if (!before.isFile() || before.size < 2 || before.size > 256_000 || (before.mode & 0o022) !== 0
        || typeof process.getuid === "function" && before.uid !== process.getuid()) return null;
      const content = readFileSync(fd, "utf8");
      const after = fstatSync(fd);
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return null;
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed) || !parsed.length || parsed.length > 100 || parsed.some(rule => !rule || typeof rule !== "object" || Array.isArray(rule))) return null;
      custom = parsed as Rule[];
    }
    const rules = [...builtin, ...custom];
    const sanitizer = new Sanitizer(rules, () => "[REDACTED]");
    const digest = stableDigest({ schema: "craft.experience-insight-datasec.v2", rules });
    return { digest, allows(value: string) { return sanitizer.text(value) === value; } };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
