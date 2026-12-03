---
name: craft-context-end
description: Review the current Codex or Claude conversation for verified, reusable Craft learning and run scoped maintenance before archiving.
---

# Craft Context End

Use this Skill only when explicitly invoked, such as `$craft-context-end` in Codex or `/craft-context:craft-context-end` in Claude Code, or when the user asks to review this session before archiving. A plain `/craft-context` request is the normal project-context entry, not an instruction to run this closeout.

1. Review only the current conversation available to the Host. Use the end-of-task capture rules in the companion `craft-context` Skill to decide independently whether Memory, Knowledge, Experience, or Notes has a supported candidate. Treat conversation claims as hypotheses: preserve only concise, non-sensitive material with the required Host identity and verified project Evidence. Do not save a transcript, routine task details, or unsupported conclusions. If nothing qualifies, skip capture.
2. Resolve the current authorized project root. Pass the exact Host `session_id`, `session_host` and authorized `user_scope_id` when available; never invent an identity. Do not scan or select other projects unless the user names one. If an identity required by a capture is unavailable, skip that capture and say why.
3. Call `craft_session_closeout` with `action: "run"` and the current project root after any supported captures. Let the tool run its bounded, repeatable checks and any evaluation dispatch allowed by the existing component workflow. Do not directly promote candidates or approve publications.
4. If the result requires conflict resolution, evidence review, confirmation, signoff or publication, present the affected item, reason and available choices. Wait for the user's decision before continuing that item.
5. For a previous run, call `craft_session_closeout` with `action: "get"`, the same project root and its exact `run_id` to inspect it. If any component failed, call `action: "resume"` with that run ID and the same project root. Never invent a run ID.
6. Summarize each component as checked, processed, evaluation queued, waiting for the user, failed, partially complete or no action needed. Include the returned `run_id` when work remains or may need resuming. Do not claim that a candidate is routeable unless the owning component reports it.

This is an explicit, interactive session action. The `SessionEnd` Hook only queues lightweight background maintenance after the session ends. It does not provide a pre-archive command or replace this Skill.
