# ADR-0044: 将已验证任务观察纳入 Experience 价值门禁

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Deciders** | Craft Context owner |

## Context

Craft Context records bounded task events in Trace and has a separate Experience learning path. A task trace event can support task finalization, recovery and evidence inspection, but is not itself a reusable lesson or default-retrieval material. Current local evidence showed terminal retry records without confirming that each had become a classified Experience observation, candidate or later retrieval.

The current task-trace distillation draft keeps ordinary verified successes only in Trace and creates candidates after explicit requests or detected correction and recovery. That leaves a gap for useful learning that does not appear as a correction, including a decision rationale, a failure lesson or a condition under which a method applies.

## Decision

For supported coding, testing and debugging tasks, retain a content-minimized task observation after verified completion. Apply an Experience value gate to decide whether the observation yields a project-scoped, non-routeable candidate. Candidates may express judgment, trade-offs, failure lessons and applicability limits as well as procedures. A task with no reusable learning may retain its bounded observation and finish without a candidate.

At task close, report a concise learning status: observation recorded, candidate created, or no candidate with a bounded reason. Expose a query path for pending and blocked states. Do not report a candidate as a verified or routeable capability.

The first implementation phase covers code edits, tests and debugging. It does not add browser, deployment or platform-operation adapters. Procedure candidates retain existing independent evidence, evaluation, signoff and activation gates. The phase is complete when a verified task can be traced through observation, candidate decision, later independent-task retrieval and use feedback. Claims of improved success rate, cost or latency require a separate paired evaluation.

Notes remains a separate, read-only assessment in this phase. Notes retains its purpose of storing scoped device, directory and file context. This decision does not authorize broadening Trace events into Notes or treating Notes as Experience.

## Consequences

**Positive:** Useful learning can be considered even when the task has no obvious correction event. Users can see whether capture and candidate generation completed. The acceptance bar covers retrieval and feedback rather than counting stored records.

**Negative:** Verified tasks create additional bounded observations, and the value gate may produce candidates that need review. Task-close responses and status queries gain another visible state. Independent task-effect evaluation remains necessary before claiming performance improvement.

**Neutral:** Trace remains the event and evidence record. Experience remains the owner of interpreted lessons and reusable procedures. Notes remains focused on location context.

## Alternatives considered

**Keep ordinary verified success only in Trace.** For: minimizes writes and review volume. Against: misses useful judgment and boundary learning when no correction event occurs. Why not chosen: the user chose to evaluate every verified task through a value gate while keeping candidate creation selective.

**Create an Experience candidate for every verified task.** For: maximizes capture and simplifies the learning path. Against: turns routine task completion into low-value review load and risks presenting completion as learning. Why not chosen: observation is universal within the supported scope, candidate creation remains value-gated.

**Include all task types in the first phase.** For: provides broad experience coverage. Against: browser, deployment and platform tasks have different Host event and verification contracts. Why not chosen: start with code edits, tests and debugging, then add adapters against verified Host support.

**Measure performance improvement in the first implementation gate.** For: ties delivery directly to user value. Against: requires an independent task set, evaluator and paired runs beyond the capture/retrieval implementation. Why not chosen: first prove the full data and use path, then run an independent effect evaluation.

## References

- [Craft Experience task-trace distillation design](../superpowers/specs/2026-11-26-experience-task-trace-distillation-design.md)
- [Experience beyond procedures](0043-experience-beyond-procedures.md)
- [Craft Context self-evolution gap review](../research/craft-context-self-evolution-ideal-state-gaps-2026-11-30.md)
- [Task Trace Event glossary](../../GLOSSARY.md)
