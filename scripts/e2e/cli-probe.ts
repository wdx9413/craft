import { spawnSync } from "node:child_process";

/**
 * Probe the locally installed Host CLIs without claiming they were executed.
 *
 * A probe only answers "is this CLI present, and what version does it report".
 * It is not execution evidence: a paired pilot still has to run real tasks.
 * The output is content-free so it can be attached to an evidence directory.
 */

export interface CliProbe {
  readonly host: "codex" | "claude";
  readonly available: boolean;
  readonly version: string | null;
  readonly errors: readonly string[];
}

function firstLine(value: string): string {
  return value.trim().split(/\r?\n/u)[0] ?? "";
}

function probe(command: string, args: readonly string[]): { version: string | null; errors: string[] } {
  // Args are constant literals, so embedding them in a shell command line is safe
  // and avoids Node's shell+args deprecation warning.
  const result = spawnSync([command, ...args].join(" "), { encoding: "utf8", timeout: 15_000, windowsHide: true, shell: true });
  if (result.error) return { version: null, errors: [result.error.name] };
  if (result.status !== 0) return { version: null, errors: [`exit_${String(result.status)}`] };
  const line = firstLine(String(result.stdout ?? ""));
  return line ? { version: line, errors: [] } : { version: null, errors: ["empty_version"] };
}

export function probeCodexCli(): CliProbe {
  const { version, errors } = probe("codex", ["--version"]);
  return { host: "codex", available: version !== null, version, errors };
}

export function probeClaudeCli(): CliProbe {
  const { version, errors } = probe("claude", ["--version"]);
  return { host: "claude", available: version !== null, version, errors };
}

export function cliProbeEvidence(probes: readonly CliProbe[]): {
  readonly schema: "craft.cli-probe.v1";
  readonly content_free: true;
  readonly hosts: readonly CliProbe[];
} {
  return {
    schema: "craft.cli-probe.v1",
    content_free: true,
    hosts: probes.map(probe => ({ host: probe.host, available: probe.available, version: probe.version, errors: [...probe.errors] })),
  };
}
