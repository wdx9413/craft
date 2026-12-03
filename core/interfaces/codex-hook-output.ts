/** Convert the internal Hook result to Codex's event-specific stdout schema. */
export function formatCodexHookOutput(event: string, output: Record<string, unknown>): Record<string, unknown> {
  if (event === "Stop" && ("trace_capture" in output || "automatic_candidate" in output)) {
    const { trace_capture: _traceCapture, automatic_candidate: _automaticCandidate, ...hostOutput } = output;
    return hostOutput;
  }
  if (event === "PostToolUse" && "trace_capture" in output) {
    const { trace_capture: _traceCapture, ...hostOutput } = output;
    return hostOutput;
  }
  if (event !== "UserPromptSubmit" || typeof output.additionalContext !== "string") return output;
  const { additionalContext, ...rest } = output;
  const priorSpecific = rest.hookSpecificOutput;
  const specific = priorSpecific && typeof priorSpecific === "object" && !Array.isArray(priorSpecific)
    ? priorSpecific as Record<string, unknown>
    : {};
  return {
    ...rest,
    hookSpecificOutput: { ...specific, hookEventName: "UserPromptSubmit", additionalContext },
  };
}
