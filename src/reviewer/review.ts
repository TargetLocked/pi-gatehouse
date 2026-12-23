/**
 * Ask the reviewer model about one action. Every failure (no model, no key, a
 * timeout, a bad reply) comes back as a failure, never as an allow.
 */

import { readFileSync } from "node:fs";

import type { AssistantMessage, Context, Model, ProviderHeaders, TextContent } from "@earendil-works/pi-ai";

import type { ReviewerConfig, ThinkingLevel } from "../config";
import { type Assessment, parseAssessment, type UserAuthorization } from "./assessment";
import { buildSystemPrompt, buildUserMessage, type PlannedAction, type PromptFiles, type ReviewContext } from "./prompt";

/** Structurally pi-ai's `completeSimple`; injected so tests can fake it. */
export type CompleteFn = (
  model: Model<any>,
  context: Context,
  options?: {
    signal?: AbortSignal;
    apiKey?: string;
    headers?: ProviderHeaders;
    sessionId?: string;
    maxRetries?: number;
    maxRetryDelayMs?: number;
    reasoning?: Exclude<ThinkingLevel, "off">;
  },
) => Promise<AssistantMessage>;

export interface ModelRegistryLike {
  find(provider: string, modelId: string): Model<any> | undefined;
  getApiKeyAndHeaders(
    model: Model<any>,
  ): Promise<{ ok: true; apiKey?: string; headers?: ProviderHeaders } | { ok: false; error: string }>;
}

export interface ReviewRequest {
  config: ReviewerConfig;
  action: PlannedAction;
  context: ReviewContext;
  registry: ModelRegistryLike;
  /** The session's model, used when the config names none. */
  sessionModel?: Model<any>;
  sessionId?: string;
  maxAuthorization?: UserAuthorization;
  signal?: AbortSignal;
  /** Told what the model call cost, whatever became of the answer. */
  onUsage?(reply: AssistantMessage): void;
}

export type ReviewResult =
  | { ok: true; assessment: Assessment; model: string; ms: number }
  | { ok: false; failure: string; cancelled?: boolean; model?: string; ms: number };

export class Reviewer {
  constructor(
    private readonly complete: CompleteFn,
    private readonly prompts: PromptFiles,
    private readonly now: () => number = Date.now,
  ) {}

  async review(request: ReviewRequest): Promise<ReviewResult> {
    const startedAt = this.now();
    const { config } = request;
    const model = this.findModel(request);
    const modelName = model ? `${model.provider}/${model.id}` : config.model;
    const fail = (failure: string, cancelled = false): ReviewResult => ({
      ok: false,
      failure,
      ...(cancelled ? { cancelled } : {}),
      model: modelName,
      ms: this.now() - startedAt,
    });
    if (!model) {
      return fail(config.model ? `the model ${config.model} was not found` : "the session has no model to review with");
    }

    let policy = this.prompts.defaultPolicy;
    if (config.policyFile) {
      try {
        policy = readFileSync(config.policyFile, "utf8");
      } catch (error) {
        return fail(`the policy file could not be read: ${(error as Error).message}`);
      }
    }

    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (request.signal?.aborted) return fail("cancelled", true);
    request.signal?.addEventListener("abort", cancel, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, config.timeoutMs);
    const stopped = (fallback: string): ReviewResult => {
      if (request.signal?.aborted) return fail("cancelled", true);
      return fail(timedOut ? `no answer within ${config.timeoutMs / 1000} seconds` : fallback);
    };

    try {
      const work = (async () => {
        const auth = await request.registry.getApiKeyAndHeaders(model);
        if (!auth.ok) return fail(`no credentials: ${auth.error}`);
        const reply = await this.complete(
          model,
          {
            systemPrompt: buildSystemPrompt(this.prompts, policy, config.extraPolicy),
            messages: [
              {
                role: "user",
                content: buildUserMessage(request.context, request.action, config.maxTranscriptChars),
                timestamp: this.now(),
              },
            ],
          },
          {
            signal: controller.signal,
            apiKey: auth.apiKey,
            headers: auth.headers,
            // Some providers reject requests without a session id, and others
            // use it for cache routing. This prompt differs from the agent's.
            sessionId: request.sessionId ? `${request.sessionId}-gatehouse` : undefined,
            maxRetries: config.maxRetries,
            maxRetryDelayMs: config.timeoutMs,
            reasoning: config.thinkingLevel === "off" ? undefined : config.thinkingLevel,
          },
        );
        request.onUsage?.(reply);
        if (reply.stopReason === "error" || reply.stopReason === "aborted") {
          return stopped(reply.errorMessage ?? "the model returned an error");
        }
        const text = reply.content
          .filter((part): part is TextContent => part.type === "text")
          .map((part) => part.text)
          .join("");
        const parsed = parseAssessment(text, { maxAuthorization: request.maxAuthorization });
        if (!parsed.ok) return fail(parsed.error);
        const result: ReviewResult = {
          ok: true,
          assessment: parsed.assessment,
          model: modelName as string,
          ms: this.now() - startedAt,
        };
        return result;
      })();
      // A provider that ignores the signal must not hold the agent either.
      const abandoned = new Promise<ReviewResult>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(stopped("cancelled")), { once: true });
      });
      work.catch(() => {});
      return await Promise.race([work, abandoned]);
    } catch (error) {
      return stopped((error as Error)?.message ?? "the call failed");
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", cancel);
    }
  }

  private findModel({ config, registry, sessionModel }: ReviewRequest): Model<any> | undefined {
    if (!config.model) return sessionModel;
    const slash = config.model.indexOf("/");
    return registry.find(config.model.slice(0, slash), config.model.slice(slash + 1));
  }
}
