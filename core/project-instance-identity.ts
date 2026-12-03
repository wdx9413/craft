import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "./infrastructure/store.ts";

function observeProjectRoot(root: string, projectId: string): string {
  const before = lstatSync(root, { bigint: true });
  if (!before.isDirectory() || realpathSync(root) !== root) throw new Error("Project root is unavailable or changed");
  const after = lstatSync(root, { bigint: true });
  if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs)
    throw new Error("Project root changed during observation");
  return `sha256:${createHash("sha256").update(`${projectId}\0${before.dev}\0${before.ino}\0${before.birthtimeNs}`).digest("hex")}`;
}

/** A central observation detects some root replacements; it is not proof of recovery identity. */
export function provisionProjectInstance(root: string, projectId: string): JsonObject {
  try {
    if (lstatSync(join(root, ".craft_data"), { throwIfNoEntry: false }))
      return { instance_evidence_status: "unavailable", instance_evidence_reason: "existing_project_data" };
    const instanceObservation = observeProjectRoot(root, projectId);
    return { instance_evidence_status: "observed", instance_evidence_strength: "weak", instance_observation_digest: instanceObservation };
  } catch {
    return { instance_evidence_status: "unavailable", instance_evidence_reason: "observation_failed" };
  }
}

/** Old identities keep their original values; new observations fail closed when the root changes. */
export function assertProjectInstance(root: string, projectId: string, identity: JsonObject): void {
  if (identity.instance_evidence_status !== "observed" && identity.instance_observation_digest === undefined) return;
  try {
    if (identity.instance_evidence_status !== "observed" || identity.instance_evidence_strength !== "weak"
      || typeof identity.instance_observation_digest !== "string" || observeProjectRoot(root, projectId) !== identity.instance_observation_digest)
      throw new Error("Project root observation does not match");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ESTALE", "EIO", "ELOOP"].includes(code)) {
      throw Object.assign(new Error("PROJECT_INSTANCE_UNAVAILABLE: project root could not be inspected; retry later", { cause: error }), { code: "PROJECT_INSTANCE_UNAVAILABLE" });
    }
    throw Object.assign(new Error("PROJECT_INSTANCE_INVALID: registered project instance cannot be verified", { cause: error }), { code: "PROJECT_INSTANCE_INVALID" });
  }
}
