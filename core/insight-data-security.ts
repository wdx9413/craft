import { Sanitizer } from "@craft/capability-datasec/rules";
import { resolveDatasecPolicy, readTrustedRuleFile, type DataSecPolicy } from "./datasec-policy.ts";

export interface InsightDataSecurityPolicy {
  readonly digest: string;
  readonly policy: DataSecPolicy;
  allows(content: string): boolean;
}

/** Use the shared DataSec policy: the trusted local rule file when set, otherwise the
 * environment selection, otherwise the phone/email default. */
export function loadInsightDataSecurityPolicy(env: NodeJS.ProcessEnv): InsightDataSecurityPolicy | null {
  try {
    const policy = resolveDatasecPolicy({ env, readRuleFile: readTrustedRuleFile });
    const sanitizer = new Sanitizer(policy.rules, () => "[REDACTED]");
    return { digest: policy.digest, policy, allows(value: string) { return sanitizer.text(value) === value; } };
  } catch { return null; }
}
