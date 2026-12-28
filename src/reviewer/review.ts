/**
 * Ask the reviewer model about one action. Every failure (no model, no key, a
 * timeout, a bad reply) comes back as a failure, never as an allow.
 *
 * The model may look things up first, for a few rounds. See checks.ts.
 */

import { readFileSync } from "node:fs";

import type { AssistantMessage, Context, Message, Model, ProviderHeaders, TextContent, ToolCall } from "@earendil-works/pi-ai";

import type { ReviewerConfig, ThinkingLevel } from "../config";
import { type Assessment, parseAssessment, type UserAuthorization } from "./assessment";
import { CHECK_TOOLS, type CheckAccess, runCheck } from "./checks";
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
    onPayload?(payload: unknown): unknown;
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
  /** What the reviewer may open. Without it, it decides from the request alone. */
  access?: CheckAccess;
  signal?: AbortSignal;
  /** Told what the model call cost, whatever became of the answer. */
  onUsage?(reply: AssistantMessage): void;
}

export type ReviewResult =
  | { ok: true; assessment: Assessment; model: string; ms: number; checks?: string[] }
  | { ok: false; failure: string; cancelled?: boolean; model?: string; ms: number; checks?: string[] };

const CHECKS_PER_ROUND = 8;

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
    const checks: string[] = [];
    const checked = () => (checks.length ? { checks } : {});
    const modelName = model ? `${model.provider}/${model.id}` : config.model;
    const fail = (failure: string, cancelled = false): ReviewResult => ({
      ok: false,
      failure,
      ...(cancelled ? { cancelled } : {}),
      model: modelName,
      ms: this.now() - startedAt,
      ...checked(),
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
        const { access } = request;
        const rounds = access ? config.checkRounds : 0;
        const { blocks, settled } = buildUserMessage(request.context, request.action, config.maxTranscriptChars);
        const messages: Message[] = [
          { role: "user", content: blocks.map((text) => ({ type: "text", text })), timestamp: this.now() },
        ];
        const ask = async () => {
          const reply = await this.complete(
            model,
            {
              systemPrompt: buildSystemPrompt(this.prompts, policy, config.extraPolicy, rounds),
              messages: [...messages],
              ...(rounds > 0 ? { tools: CHECK_TOOLS } : {}),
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
              onPayload: (payload) => moveCacheMarker(payload, settled),
            },
          );
          request.onUsage?.(reply);
          return reply;
        };

        let reply = await ask();
        for (let round = 1; access && reply.stopReason === "toolUse"; round++) {
          // Past the last round it gets one more turn, in which nothing is looked up.
          const over = round > rounds;
          if (round > rounds + 1) return fail("it asked for more checks instead of an answer");
          const calls = reply.content.filter((part): part is ToolCall => part.type === "toolCall");
          const results = await Promise.all(
            calls.map((call, i) => {
              if (over) return { text: "Not done: no checks are left.", isError: true };
              if (i < CHECKS_PER_ROUND) return runCheck(call, access, controller.signal);
              return { text: `Not done: ${CHECKS_PER_ROUND} checks at a time are the limit.`, isError: true };
            }),
          );
          controller.signal.throwIfAborted();
          for (const { name, arguments: args } of over ? [] : calls.slice(0, CHECKS_PER_ROUND)) {
            checks.push([name, args?.text, args?.path].filter((part) => typeof part === "string").join(" "));
          }
          const last = round >= rounds ? "\n\n(There are no checks left. Give your final answer now.)" : "";
          messages.push(
            reply,
            ...calls.map((call, i): Message => ({
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: "text", text: `${results[i]?.text}${i === calls.length - 1 ? last : ""}` }],
              isError: results[i]?.isError ?? true,
              timestamp: this.now(),
            })),
          );
          reply = await ask();
        }
        if (reply.stopReason === "error" || reply.stopReason === "aborted") {
          return stopped(reply.errorMessage ?? "the model returned an error");
        }
        const text = reply.content
          .filter((part): part is TextContent => part.type === "text")
          .map((part) => part.text)
          .join("");
        // Some providers send nothing when their own filter blocks the prompt.
        if (!text.trim()) return fail("the model sent an empty reply");
        const parsed = parseAssessment(text, { maxAuthorization: request.maxAuthorization });
        if (!parsed.ok) return fail(parsed.error);
        const result: ReviewResult = {
          ok: true,
          assessment: parsed.assessment,
          model: modelName as string,
          ms: this.now() - startedAt,
          ...checked(),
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

/**
 * Anthropic-style APIs cache up to a marker. Pi puts one on the end of the
 * conversation, which is different in every review. Move it to the last block
 * that later reviews repeat. Other payloads are left as they are.
 */
export function moveCacheMarker(payload: unknown, settled: number): unknown {
  const messages = (payload as { messages?: { role?: string; content?: unknown }[] } | undefined)?.messages;
  if (!Array.isArray(messages) || settled < 1) return undefined;
  const blocksOf = (message: { content?: unknown } | undefined) =>
    (Array.isArray(message?.content) ? message.content : []) as Record<string, unknown>[];
  const marked = blocksOf(messages.at(-1)).findLast((block) => block.cache_control);
  const target = blocksOf(messages.find(({ role }) => role === "user"))[settled - 1];
  if (!marked || !target || marked === target) return undefined;
  target.cache_control = marked.cache_control;
  delete marked.cache_control;
  return payload;
}
