import { loadInsightDataSecurityPolicy } from "./insight-data-security.ts";
import { stableDigest } from "../../core/digest.ts";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registeredLearningProjectScopes, interactionEnrollmentEpoch } from "../../core/evolution-project-binding.ts";
import { McpServer } from "../../core/mcp.ts";
import { openCapabilityService } from "../../core/interfaces/mcp/runtime.ts";
import { presentStorageOwners } from "../../core/infrastructure/owned-catalog.ts";
import { craftPaths, dataRoot } from "../../core/infrastructure/paths.ts";
import type { JsonObject } from "../../core/infrastructure/store.ts";

export function learningOwnerFailureKind(error: unknown): string {
  if (!(error instanceof Error)) return "Error";
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name) ? error.name : "Error";
}

/** Local Worker calls retain the same public tool allowlist and argument checks as MCP calls. */
export async function openOwnedLearningClients(env: NodeJS.ProcessEnv = process.env) {
  const root = craftPaths(dataRoot(env)).root;
  const runtimes = new Map<string, Awaited<ReturnType<typeof openCapabilityService>>>();
  const insightClaims = new Map<string, { db: DatabaseSync; scope: string; key: string }>();
  const conflictBatches = new Map<string, { scope: string; generation: string; candidates: JsonObject[]; expires: number }>();
  const servers = new Map<string, McpServer>();
  const owners = new Set<string>(presentStorageOwners(root));
  const supportedOwners = new Set(["context", "experience", "knowledge", "memory", "notes", "eval", "runtime"]);
  const opening = new Map<string, Promise<void>>();
  const retryAfter = new Map<string, number>();
  let nextDiscoveryAt = 0;
  const discoverOwners = () => {
    const now = Date.now();
    if (now < nextDiscoveryAt) return;
    nextDiscoveryAt = now + 5_000;
    for (const owner of presentStorageOwners(root)) owners.add(owner);
  };
  const openOwner = async (owner: string): Promise<void> => {
    if (!supportedOwners.has(owner) || servers.has(owner)) return;
    if (Date.now() < (retryAfter.get(owner) ?? 0)) return;
    const inProgress = opening.get(owner);
    if (inProgress) return inProgress;
    const attempt = (async () => {
      try {
        const runtime = await openCapabilityService(owner, owner === "context" ? env : { ...env, CRAFT_CONTEXT_MEMBERS: "" });
        runtimes.set(owner, runtime);
        servers.set(owner, new McpServer(runtime.service, owner === "experience" || owner === "knowledge" ? `component-${owner}-worker` : runtime.mode));
        retryAfter.delete(owner);
      } catch (error) {
        retryAfter.set(owner, Date.now() + 30_000);
        process.stderr.write(`Craft learning ${owner} owner unavailable (${learningOwnerFailureKind(error)}); its pass will report blocked.\n`);
      }
    })();
    opening.set(owner, attempt);
    try { await attempt; } finally { opening.delete(owner); }
  };
  try {
    for (const owner of owners) await openOwner(owner);
    const configured: unknown = env.CRAFT_LEARNING_PROJECT_SCOPES ? JSON.parse(env.CRAFT_LEARNING_PROJECT_SCOPES) : [];
    if (!Array.isArray(configured) || configured.some(scope => !scope || typeof scope !== "object" || scope.kind !== "project"
      || typeof scope.id !== "string" || !scope.id.startsWith("project:"))) throw new Error("LearningProjectScopeConfigurationError");
    const projectScopes = configured as Array<{ kind: string; id: string }>;
    let sequence = 0;
    let nextToolRetryScope = 0;
    let nextStopCleanupScope = 0;
    const nextStopIntentIndex = new Map<string, number>();
    const activeLearningScopes = (store: Awaited<ReturnType<typeof openCapabilityService>>["store"]): JsonObject[] =>
      registeredLearningProjectScopes(store).filter(scope => !store.list("context_learning_enrollment", 1, item =>
        stableDigest(item.scope) === stableDigest(scope) && (item.status === "disabled" || item.status === "revoked")).length);
    const forOwner = (fallback: string) => ({ async call(name: string, args: JsonObject = {}): Promise<JsonObject> {
      const owner = name.startsWith("craft_trace_") ? "runtime" : name.startsWith("craft_evaluation_contract_") ? "eval"
        : name === "craft_memory_promotion_run" ? "memory" : name === "craft_notes_qualification_run" ? "notes"
        : name.startsWith("craft_knowledge_") ? "knowledge"
        : name.startsWith("craft_experience_") ? "experience"
        : name.startsWith("craft_evolution_") || name.startsWith("craft_learning_cycle_") ? "context" : fallback;
      const experience = runtimes.get("experience")?.service;
      if (experience && (name === "craft_experience_conflict_candidates_internal" || name === "craft_experience_conflict_clue_internal" || name === "craft_experience_conflict_release_internal")) {
        const context = runtimes.get("context")?.service, scope = typeof args.scope === "string" ? args.scope : "";
        if (name === "craft_experience_conflict_release_internal") {
          const token = String(args.token ?? ""), batch = conflictBatches.get(token);
          if (batch && batch.scope === scope && batch.generation === args.generation) conflictBatches.delete(token);
          return { status: "released" };
        }
        const policy = loadInsightDataSecurityPolicy(env);
        if (!context || !policy || policy.digest !== args.policy_digest || typeof args.generation !== "string") throw new Error("LearningAuthorizationChanged");
        const generation = args.generation;
        const authorize = () => { if (interactionEnrollmentEpoch(context.store, scope) !== generation || loadInsightDataSecurityPolicy(env)?.digest !== policy.digest) throw new Error("LearningAuthorizationChanged"); };
        return context.store.withLearningEnrollmentAuthority(scope, async () => {
          authorize();
          const { verifyInsightArchiveSource } = await import("../../core/insight-source-verification.ts");
          const verify = (source: JsonObject, project: string) => verifyInsightArchiveSource(source, project, env);
          const { listConflictCandidates, saveConflictClue } = await import("./insight-conflict-clues.ts");
          if (name === "craft_experience_conflict_candidates_internal") {
            const candidates = await listConflictCandidates(experience.store, scope, verify); authorize();
            if (!policy.allows(JSON.stringify(candidates))) throw new Error("InsightSensitiveContent");
            if (candidates.length < 2) return { candidates };
            for (const [id, batch] of conflictBatches) if (batch.expires < Date.now()) conflictBatches.delete(id);
            if (conflictBatches.size >= 32) throw new Error("ConflictBatchCapacity");
            const token = randomUUID(); conflictBatches.set(token, { scope, generation, candidates, expires: Date.now() + 120_000 });
            return { token, candidates };
          }
          const token = String(args.token ?? ""), batch = conflictBatches.get(token); conflictBatches.delete(token);
          if (!batch || batch.scope !== scope || batch.generation !== generation || batch.expires < Date.now()) throw new Error("ConflictBatchUnavailable");
          const proposal = args.proposal as JsonObject;
          if (!proposal || !policy.allows(JSON.stringify(proposal))) throw new Error("InsightSensitiveContent");
          return saveConflictClue(experience.store, scope, proposal, batch.candidates, verify, authorize);
        });
      }
      if (name === "craft_interaction_candidate_capture_internal") {
        const member = args.member, context = runtimes.get("context")?.service;
        const scope = typeof args.scope === "string" ? args.scope : "";
        if ((member !== "memory" && member !== "knowledge") || !context || !activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        if (!runtimes.has(member)) await openOwner(member);
        const target = runtimes.get(member)?.service;
        if (!target) throw new Error("LearningOwnerUnavailable");
        target.store.setProjectAliasSource(context.store);
        const policy = loadInsightDataSecurityPolicy(env);
        if (!policy || policy.digest !== args.policy_digest || !policy.allows(JSON.stringify({ title: args.title, content: args.content, uncertainty: args.uncertainty }))) throw new Error("InsightDataSecPolicyUnavailable");
        const { saveInteractionCandidate, InteractionRevokedError } = await import("../../core/interaction-candidates.ts");
        const { verifyInsightArchiveSource } = await import("../../core/insight-source-verification.ts");
        context.store.recoverCommittedLearningAuthority(scope);
        return context.store.withLearningEnrollmentAuthority(scope, async () => {
          const epoch = interactionEnrollmentEpoch(context.store, scope);
          if (!epoch || args.generation !== epoch) throw new Error("LearningAuthorizationChanged");
          const authorize = () => { if (interactionEnrollmentEpoch(context.store, scope) !== epoch || loadInsightDataSecurityPolicy(env)?.digest !== policy.digest) throw new Error("LearningAuthorizationChanged"); };
          try {
            const saved = await saveInteractionCandidate(target.store, member, { ...args, authorization_epoch: epoch }, async (source, project) => {
              const result = await verifyInsightArchiveSource(source, project, env); authorize(); return result;
            }, authorize);
            authorize(); return { candidate: saved, raw_content_stored: false };
          } catch (error) {
            if (error instanceof InteractionRevokedError) { authorize(); return { status: "revoked_anchor", candidate: null, raw_content_stored: false }; }
            throw error;
          }
        });
      }
      if (experience && name === "craft_experience_terminal_retry_cleanup_internal") {
        const context = runtimes.get("context")?.service, runtime = runtimes.get("runtime")?.service;
        if (!context || !runtime) throw new Error("RecoveryOwnerUnavailable");
        const scopes = registeredLearningProjectScopes(context.store, true);
        const activeScopes = activeLearningScopes(context.store);
        const { checkpointToolTraceQueue, listDueStopIntents, retireInactiveToolRetries } = await import("../../core/interfaces/codex-tool-trace-retry.ts");
        const { CodexHostTraceCapture } = await import("../../core/interfaces/codex-host-trace-capture.ts");
        let checkpointPending = false;
        for (let offset = 0; offset < scopes.length; offset++) {
          const index = (nextStopCleanupScope + offset) % scopes.length, scope = scopes[index]!;
          if (scope.kind !== "project" || typeof scope.id !== "string") continue;
          const active = activeScopes.some(item => item.id === scope.id);
          if (checkpointToolTraceQueue(root, scope.id).cleanup_status === "checkpoint_pending") checkpointPending = true;
          if (!active) {
            const retired = retireInactiveToolRetries(root, scope.id);
            if (retired.status === "retired_inactive") { nextStopCleanupScope = (index + 1) % scopes.length; return { ...retired, reason_code: "project_inactive_expired" }; }
          }
          const dueItems = listDueStopIntents(root, scope.id);
          if (!dueItems.length) continue;
          const dueIndex = (nextStopIntentIndex.get(scope.id) ?? 0) % dueItems.length;
          const due = dueItems[dueIndex]!;
          nextStopIntentIndex.set(scope.id, (dueIndex + 1) % dueItems.length);
          nextStopCleanupScope = (index + 1) % scopes.length;
          return { ...new CodexHostTraceCapture(experience).cleanupNoToolStopIntent(String(due.id), scope.id, Date.now(), active),
            ...(checkpointPending ? { cleanup_status: "checkpoint_pending" } : {}) };
        }
        return checkpointPending ? { status: "idle", cleanup_status: "checkpoint_pending" } : { status: "idle" };
      }
      if (name === "craft_experience_tool_trace_retry_internal") {
        const context = runtimes.get("context")?.service, runtime = runtimes.get("runtime")?.service;
        if (!context || !runtime) throw new Error("RecoveryOwnerUnavailable");
        const scopes = activeLearningScopes(context.store);
        const { processToolTraceRetry, toolTraceRetryQueueStats } = await import("../../core/interfaces/codex-tool-trace-retry.ts");
        const { CodexHostTraceCapture } = await import("../../core/interfaces/codex-host-trace-capture.ts");
        const outcomes: Array<Record<string, unknown>> = [];
        const queueStats: Array<Record<string, unknown>> = [];
        const maxBatch = 16;
        for (let offset = 0; offset < scopes.length && outcomes.length < maxBatch; offset++) {
          const index = (nextToolRetryScope + offset) % scopes.length;
          const scope = scopes[index]!;
          if (scope.kind !== "project" || typeof scope.id !== "string") continue;
          queueStats.push({ project_scope_id: scope.id, ...toolTraceRetryQueueStats(root, scope.id) });
          for (let item = 0; item < maxBatch - outcomes.length; item++) {
            const result = processToolTraceRetry(root, scope.id, event => new CodexHostTraceCapture(runtime).captureTool(event, { kind: "project", id: String(scope.id) }, true));
            if (result.status === "idle") break;
            outcomes.push({ project_scope_id: scope.id, ...result });
            if (result.status === "waiting") break;
          }
          nextToolRetryScope = (index + 1) % scopes.length;
        }
        const pendingLowerBound = queueStats.reduce((sum, item) => sum + Number(item.pending ?? 0), 0);
        const dueLowerBound = queueStats.reduce((sum, item) => sum + Number(item.due ?? 0), 0);
        const oldestAge = Math.max(0, ...queueStats.map(item => Number(item.oldest_age_ms ?? 0)));
        const projectScopeCount = scopes.filter(scope => scope.kind === "project" && typeof scope.id === "string").length;
        return outcomes.length ? { status: outcomes.some(item => item.status === "waiting") ? "waiting" : "processed",
          processed: outcomes.filter(item => item.status === "replayed_degraded_unknown").length, outcomes,
          batch_limit: maxBatch, scopes_scanned: queueStats.length, scopes_total: projectScopeCount,
          queue_scan_complete: queueStats.length === projectScopeCount, pending_lower_bound: pendingLowerBound,
          due_lower_bound: dueLowerBound, pending_is_lower_bound: queueStats.length !== projectScopeCount,
          oldest_age_ms: oldestAge, queue_stats: queueStats }
          : { status: "idle", processed: 0, outcomes: [], batch_limit: maxBatch, scopes_scanned: queueStats.length,
            scopes_total: projectScopeCount, queue_scan_complete: queueStats.length === projectScopeCount,
            pending_lower_bound: pendingLowerBound, due_lower_bound: dueLowerBound, pending_is_lower_bound: queueStats.length !== projectScopeCount,
            oldest_age_ms: oldestAge, queue_stats: queueStats };
      }
      if (name === "craft_experience_insight_projects_internal") {
        const context = runtimes.get("context")?.service;
        if (!context) throw new Error("LearningProjectScopeForbidden");
        let unavailable = 0;
        const scopes = activeLearningScopes(context.store).flatMap(scope => {
          try {
            context.store.prepareLearningEnrollmentAuthority(String(scope.id));
            const generation = interactionEnrollmentEpoch(context.store, String(scope.id));
            if (generation) return [{ ...scope, authorization_generation: generation }];
          } catch { /* A single unavailable project must not block others. */ }
          unavailable++; return [];
        });
        return { scopes, ...(unavailable ? { unavailable_projects: unavailable, reason: "project_authority_unavailable" } : {}), raw_content_stored: false };
      }
      if (name === "craft_experience_insight_claim_internal" || name === "craft_experience_insight_release_internal") {
        const scope = args.scope, key = args.key, context = runtimes.get("context")?.service;
        if (typeof scope !== "string" || !/^project:[a-f0-9]{64}$/u.test(scope) || !context) throw new Error("LearningProjectScopeForbidden");
        if (typeof key !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(key)) throw new Error("InsightProcessedKeysInvalid");
        if (name === "craft_experience_insight_release_internal") {
          const token = String(args.token ?? ""), claim = insightClaims.get(token);
          if (!claim || claim.scope !== scope || claim.key !== key) throw new Error("InsightClaimUnavailable");
          insightClaims.delete(token); claim.db.close(); return { status: "released" };
        }
        if (!activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        if (interactionEnrollmentEpoch(context.store, scope) !== args.generation || loadInsightDataSecurityPolicy(env)?.digest !== args.policy_digest) throw new Error("LearningAuthorizationChanged");
        let directory = root;
        for (const part of ["project", createHash("sha256").update(scope.slice(8)).digest("hex"), "insight-locks"]) {
          directory = join(directory, part);
          if (!existsSync(directory)) try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
          const stat = lstatSync(directory); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("InsightClaimPathInvalid");
        }
        const file = join(directory, `${key.slice(7, 9)}.db`);
        if (existsSync(file)) { const stat = lstatSync(file); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("InsightClaimPathInvalid"); }
        const db = new DatabaseSync(file);
        try { db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"); }
        catch (error) { db.close(); if (error instanceof Error && /locked|busy/iu.test(error.message)) return { status: "busy" }; throw error; }
        const token = randomUUID(); insightClaims.set(token, { db, scope, key }); return { status: "claimed", token };
      }
      if (experience && (name === "craft_experience_insight_processed_get_internal" || name === "craft_experience_insight_processed_put_internal")) {
        const context = runtimes.get("context")?.service, scope = args.scope;
        if (typeof scope !== "string" || !context || !activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        if (interactionEnrollmentEpoch(context.store, scope) !== args.generation || loadInsightDataSecurityPolicy(env)?.digest !== args.policy_digest) throw new Error("LearningAuthorizationChanged");
        const keys = args.keys;
        if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100 || keys.some(key => typeof key !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(key))) throw new Error("InsightProcessedKeysInvalid");
        return context.store.withLearningEnrollmentAuthority(scope, async () => {
        if (interactionEnrollmentEpoch(context.store, scope) !== args.generation || loadInsightDataSecurityPolicy(env)?.digest !== args.policy_digest) throw new Error("LearningAuthorizationChanged");
        const ids = [...new Set(keys as string[])].map(key => `experience_insight_processed_${stableDigest({ scope, key }).slice(-32)}`);
        if (name === "craft_experience_insight_processed_put_internal") for (let i = 0; i < ids.length; i++) {
          const id = ids[i]!, key = [...new Set(keys as string[])][i]!;
          if (!experience.store.find("experience_insight_processed", id)) {
            try { experience.store.create("experience_insight_processed", id, { scope, key, content_stored: false }); }
            catch (error) { if (!experience.store.find("experience_insight_processed", id)) throw error; }
          }
        }
        const found = ids.map(id => experience.store.find("experience_insight_processed", id));
        if (found.some(item => item && (item.scope !== scope || typeof item.key !== "string"))) throw new Error("InsightProcessedIndexInvalid");
        return { keys: found.filter(Boolean).map(item => item!.key), content_stored: false };
        });
      }
      if (experience && (name === "craft_experience_terminal_retry_list_internal" || name === "craft_experience_terminal_retry_run_internal")) {
        const context = runtimes.get("context")?.service, runtime = runtimes.get("runtime")?.service;
        if (!context || !runtime) throw new Error("RecoveryOwnerUnavailable");
        if (name === "craft_experience_terminal_retry_list_internal") {
          const afterId = args.after_id === undefined ? "" : args.after_id;
          if (typeof afterId !== "string" || afterId.length > 192) throw new Error("RecoveryCursorInvalid");
          const page = experience.store.listByIdPage("experience_terminal_trace_retry", afterId, 100);
          const scopes = activeLearningScopes(context.store);
          return { retries: page.records.filter(item => (item.status === "pending" || item.status === "awaiting_finalization"
            && typeof item.recover_after_ms === "number" && item.recover_after_ms <= Date.now()) && scopes.some(scope => scope.id === item.scope))
            .map(item => ({ retry_id: item.id, scope: item.scope })), next_cursor: page.has_more ? page.next_cursor : null };
        }
        const scope = typeof args.scope === "string" ? args.scope : "", retryId = typeof args.retry_id === "string" ? args.retry_id : "";
        if (!activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        const { CodexHostTraceCapture } = await import("../../core/interfaces/codex-host-trace-capture.ts");
        if (!activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        return new CodexHostTraceCapture(experience).consumeTerminalRetry(retryId, scope);
      }
      if (experience && name.startsWith("craft_experience_recovery_") && name.endsWith("_internal")) {
        const context = runtimes.get("context")?.service, runtime = runtimes.get("runtime")?.service;
        if (!context || !runtime) throw new Error("RecoveryOwnerUnavailable");
        const scopes = activeLearningScopes(context.store);
        if (name === "craft_experience_recovery_list_internal") {
          const now = Date.now();
          const afterId = args.after_id === undefined ? "" : args.after_id;
          if (typeof afterId !== "string" || afterId.length > 192) throw new Error("RecoveryCursorInvalid");
          const page = experience.store.listByIdPage("experience_trace_distillation_ticket", afterId, 100);
          const tickets = page.records.filter(item =>
            scopes.some(scope => scope.id === item.project_scope_id) && (item.status === "background_pending"
              || ["pending_continuation", "retryable"].includes(String(item.status)) && Number(item.expires_at_ms) > now
              || item.status === "background_claimed" && Number(item.lease_expires_at_ms) <= now));
          return { tickets: tickets.map(ticket => ({ ticket_id: ticket.id, scope: ticket.project_scope_id })),
            next_cursor: page.has_more ? page.next_cursor : null };
        }
        const scope = typeof args.scope === "string" ? args.scope : "";
        if (!scopes.some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        const ticketId = typeof args.ticket_id === "string" ? args.ticket_id : "";
        const ticket = experience.store.find("experience_trace_distillation_ticket", ticketId);
        if (!ticket || ticket.project_scope_id !== scope) throw new Error("RecoveryTicketUnavailable");
        const policy = loadInsightDataSecurityPolicy(env);
        if (!policy || policy.digest !== args.policy_digest) throw new Error("InsightDataSecPolicyUnavailable");
        const recovery = await import("../../core/application/use-cases/trace-distillation.ts");
        if (!activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        if (name === "craft_experience_recovery_claim_internal") return recovery.claimBackgroundRecovery(experience, runtime.store, scope, ticketId);
        if (name === "craft_experience_recovery_complete_internal") {
          if (!policy.allows(JSON.stringify(args.candidate ?? {}))) throw new Error("InsightSensitiveContent");
          if (typeof args.lease_token !== "string" || args.decision !== "skip" && args.decision !== "candidate") throw new Error("RecoveryDecisionInvalid");
          return recovery.completeBackgroundRecovery(experience, runtime.store, scope, ticketId, args.lease_token, args.decision, args.candidate);
        }
        throw new Error("RecoveryOperationUnsupported");
      }
      if (experience && (name === "craft_experience_insight_capture_internal" || name === "craft_experience_insight_lookup_internal")) {
        const context = runtimes.get("context")?.service;
        if (!context) throw new Error("LearningProjectScopeForbidden");
        const scopes = activeLearningScopes(context.store);
        const scope = typeof args.scope === "string" ? args.scope : "";
        if (!scopes.some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        const source = args.source_ref as JsonObject | undefined;
        if (!source || source.kind !== "verified_host_archive" || source.project_scope_id !== scope || typeof source.task_id !== "string") throw new Error("LearningSourceInvalid");
        const { readCodexExperienceCandidateTask } = await import("../../core/codex-session-archive.ts");
        const current = await readCodexExperienceCandidateTask(source.task_id, scope, {}, env);
        if (current.status !== "ready" || current.source_ref !== source.source_digest || current.session_id !== source.session_id
          || current.turn_id !== source.turn_id || current.project_scope_id !== scope) throw new Error("LearningSourceChanged");
        if (source.related_sources !== undefined) {
          if (!Array.isArray(source.related_sources) || source.related_sources.length > 4) throw new Error("LearningSourceInvalid");
          const ids = new Set([source.task_id]);
          for (const value of source.related_sources) {
            if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LearningSourceInvalid");
            const related = value as JsonObject;
            if (related.kind !== "verified_host_archive" || related.project_scope_id !== scope || typeof related.task_id !== "string"
              || ids.has(related.task_id) || related.related_sources !== undefined) throw new Error("LearningSourceInvalid");
            ids.add(related.task_id);
            const reread = await readCodexExperienceCandidateTask(related.task_id, scope, {}, env);
            if (reread.status !== "ready" || reread.source_ref !== related.source_digest || reread.session_id !== related.session_id
              || reread.turn_id !== related.turn_id || reread.project_scope_id !== scope) throw new Error("LearningSourceChanged");
          }
        }
        if (!activeLearningScopes(context.store).some(item => item.id === scope)) throw new Error("LearningProjectScopeForbidden");
        const revokedAnchor = () => experience.store.list("experience_procedure", 1, item => {
          const prior = item.source_ref as JsonObject | undefined;
          return item.scope === scope && item.experience_insight_candidate === true && item.lifecycle === "rolled_back"
            && prior?.kind === "verified_host_archive" && prior.project_scope_id === scope
            && prior.task_id === source.task_id && prior.session_id === source.session_id && prior.turn_id === source.turn_id;
        }).length > 0;
        if (name === "craft_experience_insight_lookup_internal") {
          if (revokedAnchor()) return { candidate: null, status: "revoked_anchor" };
          const sourceDigest = stableDigest({ scope, source });
          const candidate = experience.store.list("experience_procedure", 1, item => item.experience_insight_source_digest === sourceDigest)[0];
          return { candidate: candidate ?? null };
        }
        const content = JSON.stringify({ title: args.title, applies_when: args.applies_when, insight: args.insight, uncertainty: args.uncertainty });
        const policy = loadInsightDataSecurityPolicy(env);
        if (!policy || policy.digest !== args.policy_digest) throw new Error("InsightDataSecPolicyUnavailable");
        if (!policy.allows(content)) throw new Error("InsightSensitiveContent");
        if (typeof args.generation !== "string") throw new Error("LearningAuthorizationChanged");
        return context.store.withLearningEnrollmentAuthority(scope, async () => {
          const authorize = () => {
            if (interactionEnrollmentEpoch(context.store, scope) !== args.generation || loadInsightDataSecurityPolicy(env)?.digest !== policy.digest) throw new Error("LearningAuthorizationChanged");
          };
          authorize();
          const { verifyInsightArchiveSource } = await import("../../core/insight-source-verification.ts");
          if (await verifyInsightArchiveSource(source, scope, env) !== "current") throw new Error("LearningSourceChanged");
          authorize();
          const saved = experience.store.transaction(() => {
            if (revokedAnchor()) throw new Error("InsightAnchorRevoked");
            return experience.experienceProcedures.captureInsightFromHost(args);
          });
          const candidate = saved.candidate as JsonObject | undefined;
          if (!candidate || typeof candidate.id !== "string") throw new Error("InsightSaveUnconfirmed");
          const persisted = experience.store.get("experience_procedure", candidate.id);
          if (persisted.scope !== scope || persisted.identity_digest !== candidate.identity_digest) throw new Error("InsightSaveUnconfirmed");
          return { ...saved, candidate: persisted };
        });
      }
      if (experience && name === "craft_experience_learning_evaluation_dispatch_list") {
        const pending = experience.experienceLearningEvaluationList(args).dispatches as JsonObject[];
        for (const scope of projectScopes) {
          const scoped = experience.experienceLearningEvaluationList({ ...args, program_memory_scope_id: scope.id }).dispatches as JsonObject[];
          for (const dispatch of scoped) {
            const procedure = experience.store.get("experience_procedure", String(dispatch.procedure_id));
            const binding = experience.store.find("program_memory_procedure_binding", String(procedure.request_id));
            if ((binding?.scope as JsonObject | undefined)?.id === scope.id) pending.push({ ...dispatch,
              evaluation_design_ref: { kind: "evaluation_contract", id: binding!.design_id, digest: binding!.design_digest },
              candidate_ref: { kind: "experience_procedure", id: procedure.id, version: procedure.candidate_version, digest: procedure.definition_digest } });
          }
        }
        const dispatches = [...new Map(pending.map(item => [item.id, item])).values()];
        return { dispatches, count: dispatches.length };
      }
      if (experience && (name === "craft_experience_learning_evaluation_run" || name === "craft_experience_learning_evaluation_result")) {
        const dispatch = experience.store.find("experience_evaluation_dispatch", String(args.dispatch_id));
        if (typeof dispatch?.learning_work_item_id === "string") {
          const item = experience.store.find("experience_learning_work_item", dispatch.learning_work_item_id);
          if (!item) throw new Error("LearningWorkItemLeaseUnavailable");
          const active = item.active_dispatch_ref as JsonObject | null | undefined;
          if (!projectScopes.some(project => project.id === item.scope)) throw new Error("LearningProjectScopeForbidden");
          if (item.status !== "processing" || active?.id !== dispatch.id || typeof item.lease_owner !== "string" || typeof item.lease_token !== "string") throw new Error("LearningWorkItemLeaseUnavailable");
          const bound = { ...args, worker_id: item.lease_owner, lease_token: item.lease_token };
          return name.endsWith("_run") ? experience.experienceLearningEvaluationRun(bound) : experience.experienceLearningEvaluationResult(bound);
        }
        const procedure = dispatch ? experience.store.find("experience_procedure", String(dispatch.procedure_id)) : null;
        const binding = procedure ? experience.store.find("program_memory_procedure_binding", String(procedure.request_id)) : null;
        if (binding) {
          const scope = binding.scope as JsonObject;
          if (!projectScopes.some(project => project.id === scope.id)) throw new Error("LearningProjectScopeForbidden");
          const bound = { ...args, program_memory_scope_id: scope.id };
          return name.endsWith("_run") ? experience.experienceLearningEvaluationRun(bound) : experience.experienceLearningEvaluationResult(bound);
        }
      }
      if (!servers.has(owner)) {
        if (!owners.has(owner)) discoverOwners();
        if (owners.has(owner)) await openOwner(owner);
      }
      const server = servers.get(owner);
      if (!server) throw new Error("LearningOwnerUnavailable");
      const reply = await server.handle({ jsonrpc: "2.0", id: ++sequence, method: "tools/call", params: { name, arguments: args } });
      if (!reply || reply.error) throw new Error("LearningToolUnavailable");
      const result = reply.result as JsonObject;
      if (result.isError === true) throw new Error("LearningToolRejected");
      return result.structuredContent as JsonObject;
    } });
    return { context: forOwner("context"), experience: forOwner("experience"), knowledge: forOwner("knowledge"),
      memory: forOwner("memory"), notes: forOwner("notes"),
      get hasContext() { if (servers.has("context")) return true; discoverOwners(); return owners.has("context"); },
      close() { for (const claim of insightClaims.values()) claim.db.close(); insightClaims.clear(); for (const runtime of runtimes.values()) runtime.close(); } };
  } catch (error) { for (const runtime of runtimes.values()) runtime.close(); throw error; }
}
