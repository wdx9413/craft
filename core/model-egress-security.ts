import { Sanitizer } from '@craft/capability-datasec/rules';
import { resolveDatasecPolicy, type DataSecPolicy } from "./datasec-policy.ts";
import { sanitizeModelEgressRequest as sanitizeShared, type EgressProviderBinding, type EgressRequestBinding, type ModelRedactionPort } from "craft-common-base/model-compat";

export type { EgressProviderBinding, EgressRequestBinding };

/** Some installed rule sets mask values but retain the assignment, which is unsafe in trace metadata. */
export function redactAssignments(value: string): string {
  return value.replace(/(?:api[_-]?key|authorization|cookie|password|secret|token)["']?\s*[:=]\s*(?:bearer\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/giu, '[redacted]');
}

/**
 * Final content and destination check used immediately before a transport sends
 * bytes. The scrubbing algorithm is shared with craft-eval; this wrapper supplies
 * Craft's DataSec policy as the redaction port.
 */
export function sanitizeModelEgressRequest<T extends EgressRequestBinding>(spec: EgressProviderBinding, request: T,
  policy: DataSecPolicy = resolveDatasecPolicy({ includeCredentials: true })): T {
  const sanitizer = new Sanitizer(policy.rules, () => "[REDACTED]");
  const port: ModelRedactionPort = { text: (value: string) => sanitizer.text(value) };
  return sanitizeShared(spec, request, port);
}
