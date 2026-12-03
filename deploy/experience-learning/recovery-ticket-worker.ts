import { buildChatRequest, defineProvider, PROVIDER_CATALOG } from "../../core/model-gateway.ts";
import { sanitizeModelEgressRequest } from "../../core/model-egress-security.ts";
import type { JsonObject } from "../../core/infrastructure/store.ts";
import type { DistillationDependencies } from "./worker.ts";
import { loadInsightDataSecurityPolicy } from "./insight-data-security.ts";
import { completeInsightModel } from "./session-experience-insights.ts";

/** A model cannot declare that its own words were observed or stated by a user. */
function inferredOnly(candidate: JsonObject): boolean {
  const sections = [candidate.title, candidate.applies_when, candidate.exclude_when, candidate.done_criteria, candidate.failure_handling,
    ...(Array.isArray(candidate.steps) ? candidate.steps : []), ...(Array.isArray(candidate.pitfalls) ? candidate.pitfalls : [])];
  return sections.length >= 6 && sections.every(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const section = raw as JsonObject;
    return section.provenance === "inferred" && Array.isArray(section.source_refs) && section.source_refs.length === 0;
  });
}

let lastAttempt: string | undefined;

/** Consume at most one durable recovery ticket without creating a Host continuation. */
export async function runRecoveryTicketOnce(deps: DistillationDependencies): Promise<JsonObject> {
  const env = deps.env ?? process.env, policy = loadInsightDataSecurityPolicy(env);
  if (!policy) return { status: "waiting_for_datasec_policy", raw_content_stored: false };
  if (!deps.transport) return { status: "waiting_for_model", raw_content_stored: false };
  const list = await deps.client.call("craft_experience_recovery_list_internal", lastAttempt === undefined ? {} : { after_id: lastAttempt });
  if (!Array.isArray(list.tickets)) throw new Error("RecoveryTicketListInvalid");
  const candidates = list.tickets as JsonObject[];
  const ticket = candidates[0];
  if (!ticket) {
    lastAttempt = typeof list.next_cursor === "string" ? list.next_cursor : undefined;
    return { status: "idle", scan_has_more: lastAttempt !== undefined, raw_content_stored: false };
  }
  if (typeof ticket.ticket_id !== "string" || typeof ticket.scope !== "string") throw new Error("RecoveryTicketInvalid");
  const ensured = await deps.client.call("craft_evaluation_model_profile_ensure_single", { purpose: "experience_insight_capture" });
  if (ensured.status !== "ready_for_adapter" || !ensured.profile || typeof ensured.profile !== "object") return { status: "waiting_for_model" };
  const profile = ensured.profile as JsonObject;
  const detail = await deps.client.call("craft_evaluation_model_profile_get", { profile_id: profile.id, version: profile.version });
  if ((detail.readiness as JsonObject | undefined)?.status !== "ready_for_adapter") return { status: "waiting_for_model" };
  const provider = (deps.providers ?? PROVIDER_CATALOG).find(value => value.provider === profile.provider)
    ?? (detail.provider && typeof detail.provider === "object" ? defineProvider(detail.provider as JsonObject) : undefined);
  if (!provider || !provider.host_managed_auth || !["codex-cli", "claude-code"].includes(provider.provider)) return { status: "waiting_for_model", reason: "host_model_required" };
  if (deps.transport.acquireCall && !deps.transport.acquireCall(provider.provider)) return { status: "waiting_for_budget" };
  lastAttempt = ticket.ticket_id;
  const scanHasMore = candidates.length > 1 || typeof list.next_cursor === "string";
  try {
  const claim = await deps.client.call("craft_experience_recovery_claim_internal", { ...ticket, policy_digest: policy.digest });
  if (typeof claim.lease_token !== "string" || !Array.isArray(claim.sources)) throw new Error("RecoveryClaimInvalid");
  const sourceText = JSON.stringify(claim.sources, (key, value) =>
    ["id", "digest", "project_scope_id", "session_id", "turn_id", "task_id", "source_digest", "verification_digest"].includes(key)
      ? "[internal reference]" : value);
  if (!policy.allows(sourceText) || loadInsightDataSecurityPolicy(env)?.digest !== policy.digest) return { status: "sensitive_content_rejected", scan_has_more: scanHasMore };
  const request = buildChatRequest(provider, { model: String(profile.model), max_tokens: 1400, temperature: 0, messages: [
    { role: "system", content: "根据结构化 Trace 字段判断是否存在未来有用的恢复经验。没有足够依据时返回 {\"decision\":\"skip\"}，不要虚构原因、方法或验证。若确有可用经验，返回 JSON：decision=candidate、candidate 对象包含 title、applies_when、exclude_when、steps、pitfalls、done_criteria、failure_handling、focus、exclude_topics。每个单段包含 text、provenance=inferred、source_refs=[]；steps 是单段数组，pitfalls 是含 symptom、cause、provenance=inferred、source_refs=[] 的数组，focus 与 exclude_topics 是字符串数组。所有内容都是未验证推断，不得包含密钥、个人数据、路径或原始对话。" },
    { role: "user", content: sourceText },
  ] });
  const safeRequest = sanitizeModelEgressRequest(provider, request);
  if (JSON.stringify(safeRequest.body) !== JSON.stringify(request.body)) return { status: "sensitive_content_rejected", scan_has_more: scanHasMore };
  const response = await completeInsightModel(deps.transport, provider, safeRequest);
  let output: JsonObject;
  try { output = JSON.parse(response.text.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "")) as JsonObject; }
  catch { return { status: "invalid_model_output", scan_has_more: scanHasMore }; }
  if (!output || output.decision !== "skip" && output.decision !== "candidate") return { status: "invalid_model_output", scan_has_more: scanHasMore };
  const candidate = output.candidate as JsonObject | undefined;
  if (output.decision === "candidate" && (!candidate || !inferredOnly(candidate))) return { status: "invalid_model_output", scan_has_more: scanHasMore };
  if (!policy.allows(JSON.stringify(output)) || loadInsightDataSecurityPolicy(env)?.digest !== policy.digest) return { status: "sensitive_content_rejected", scan_has_more: scanHasMore };
  const complete = await deps.client.call("craft_experience_recovery_complete_internal", { ...ticket, lease_token: claim.lease_token,
    decision: output.decision, ...(candidate ? { candidate } : {}), policy_digest: policy.digest });
  if (complete.status !== "captured" && complete.status !== "skipped") throw new Error("RecoveryCompletionUnconfirmed");
  return { status: complete.status, processed: 1, raw_content_stored: false };
  } catch (error) {
    if (error instanceof Error) Object.assign(error, { scan_has_more: scanHasMore });
    throw error;
  }
}
