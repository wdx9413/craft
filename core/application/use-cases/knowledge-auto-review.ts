import type { CraftService } from "../craft-service.ts";
import type { JsonObject } from "../../infrastructure/store.ts";
import { runLocalKnowledgeReview, runLocalKnowledgeReviewAll } from "./knowledge-local-review.ts";
import { knowledgeLocalSelfAttestedEnabled } from "@craft/capability-knowledge/local-self-attestation";

/** Thin application delegate: policy belongs to the domain kernel, not the facade. */
export function installKnowledgeAutoReviewMethods(serviceClass: typeof CraftService): void {
  // Local weak trust adds one deterministic retrieval self-check per candidate
  // before the kernel assesses it. Without a scope the pass walks the active
  // project scopes so the background worker can complete the loop on its own.
  serviceClass.prototype.knowledgeAutoReview = function (args: JsonObject = {}) {
    if (args.scope_kind === undefined || args.scope_id === undefined) {
      if (!knowledgeLocalSelfAttestedEnabled()) return this.knowledgeAutoReviewKernel.assess(args);
      return runLocalKnowledgeReviewAll(this as unknown as never, args);
    }
    if (!knowledgeLocalSelfAttestedEnabled()) return this.knowledgeAutoReviewKernel.assess(args);
    return runLocalKnowledgeReview(this as unknown as never, String(args.scope_kind), String(args.scope_id), {
      ...(args.limit === undefined ? {} : { limit: args.limit }),
      ...(args.now === undefined ? {} : { now: args.now }),
      ...(args.auto_promote === undefined ? {} : { auto_promote: args.auto_promote }),
    });
  };
  serviceClass.prototype.knowledgePromotionPolicyGet = function () { return this.knowledgeAutoReviewKernel.policyGet(); };
  serviceClass.prototype.knowledgePromotionPolicySave = function (args = {}) { return this.knowledgeAutoReviewKernel.policySave(args); };
  serviceClass.prototype.knowledgeClaimSupportRecord = function (args = {}) { return this.knowledgeAutoReviewKernel.supportRecord(args); };
  serviceClass.prototype.knowledgeSemanticReviewPacket = function (args = {}) { return this.knowledgeAutoReviewKernel.reviewPacket(args); };
  serviceClass.prototype.knowledgeSemanticProviderReview = function (args = {}) { return this.knowledgeAutoReviewKernel.providerReview(args); };
  serviceClass.prototype.knowledgeHostReview = function (args = {}) { return this.knowledgeAutoReviewKernel.hostReview(args); };
}
