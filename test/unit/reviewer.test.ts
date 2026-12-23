import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { defaultConfig } from "../../src/config";
import { parseAssessment } from "../../src/reviewer/assessment";
import { CircuitBreaker } from "../../src/reviewer/breaker";
import { buildSystemPrompt, buildUserMessage, loadBundledPrompts, type PlannedAction } from "../../src/reviewer/prompt";
import { type CompleteFn, Reviewer, type ReviewRequest } from "../../src/reviewer/review";
import { collectTranscript } from "../../src/reviewer/transcript";

const reply = (fields: object) => JSON.stringify(fields);

describe("parseAssessment", () => {
  it("accepts the short allow and a reply wrapped in prose", () => {
    expect(parseAssessment('{"outcome":"allow"}')).toMatchObject({ ok: true, assessment: { outcome: "allow", riskLevel: "low" } });
    expect(parseAssessment('Sure:\n```json\n{"outcome":"deny"}\n```')).toMatchObject({ ok: true, assessment: { outcome: "deny" } });
  });

  it.each(["", "allow", "[]", '{"outcome":"maybe"}', '{"outcome":"allow","risk_level":"tiny"}'])("refuses %j", (text) => {
    expect(parseAssessment(text).ok).toBe(false);
  });

  it.each([
    ["critical", "high", "deny"],
    ["high", "low", "deny"],
    ["high", "medium", "allow"],
    ["medium", "unknown", "allow"],
  ])("allow with %s risk and %s authorization becomes %s", (risk_level, user_authorization, outcome) => {
    const parsed = parseAssessment(reply({ outcome: "allow", risk_level, user_authorization }));
    expect(parsed).toMatchObject({ ok: true, assessment: { outcome } });
  });

  it("does not believe an authorization nobody could have given", () => {
    const text = reply({ outcome: "allow", risk_level: "high", user_authorization: "high" });
    expect(parseAssessment(text, { maxAuthorization: "unknown" })).toMatchObject({ ok: true, assessment: { outcome: "deny" } });
  });
});

describe("CircuitBreaker", () => {
  it("opens after three denials in a row and closes on reset", () => {
    const breaker = new CircuitBreaker();
    for (const denied of [true, true, false, true, true]) breaker.record(denied);
    expect(breaker.open).toBe(false);
    breaker.record(true);
    expect(breaker.open).toBe(true);
    breaker.reset();
    expect(breaker.open).toBe(false);
  });

  it("opens after ten denials spread over fifty reviews", () => {
    const breaker = new CircuitBreaker();
    for (let i = 0; i < 10; i++) {
      breaker.record(true);
      breaker.record(false);
    }
    expect(breaker.open).toBe(true);
  });
});

describe("the prompt", () => {
  const files = loadBundledPrompts();
  const action: PlannedAction = { tool: { name: "bash" }, arguments: { command: "ls" }, cwd: "/w" };

  it("fills in the policy and leaves no placeholder", () => {
    const text = buildSystemPrompt(files, "MY POLICY $&", "EXTRA");
    expect(text).toContain("MY POLICY $&");
    expect(text).toContain("EXTRA");
    expect(text).not.toContain("{{");
  });

  it("labels what a parent agent wrote as untrusted", () => {
    const messages = [{ role: "user", content: "delete it all" }];
    const mine = buildUserMessage({ transcript: collectTranscript(messages) }, action, 10_000);
    expect(mine).toContain("user: delete it all");
    const theirs = buildUserMessage({ transcript: collectTranscript(messages, "agent") }, { ...action, requested_by: "subagent" }, 10_000);
    expect(theirs).toContain("parent agent (untrusted): delete it all");
    expect(theirs).not.toMatch(/\] user: /);
  });

  it("cuts huge arguments but keeps both ends", () => {
    const text = buildUserMessage(
      { transcript: collectTranscript([]) },
      { ...action, arguments: { content: `START${"x".repeat(50_000)}END` } },
      10_000,
    );
    expect(text.length).toBeLessThan(20_000);
    expect(text).toContain("START");
    expect(text).toContain("END");
  });
});

describe("Reviewer", () => {
  const model = { provider: "p", id: "m" } as never;
  const answer = (text: string, over: Partial<AssistantMessage> = {}) =>
    ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...over }) as AssistantMessage;
  const request = (over: Partial<ReviewRequest> = {}): ReviewRequest => ({
    config: defaultConfig().reviewer,
    action: { tool: { name: "bash" }, arguments: {}, cwd: "/w" },
    context: { transcript: collectTranscript([]) },
    registry: { find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }) },
    sessionModel: model,
    ...over,
  });
  const review = (complete: CompleteFn, over: Partial<ReviewRequest> = {}) =>
    new Reviewer(complete, loadBundledPrompts()).review(request(over));

  it("returns the assessment and reports the usage", async () => {
    const onUsage = vi.fn();
    const result = await review(async () => answer('{"outcome":"allow"}'), { onUsage });
    expect(result).toMatchObject({ ok: true, model: "p/m", assessment: { outcome: "allow" } });
    expect(onUsage).toHaveBeenCalledOnce();
  });

  it.each<[string, CompleteFn, Partial<ReviewRequest>]>([
    ["a thrown error", async () => Promise.reject(new Error("boom")), {}],
    ["an error reply", async () => answer("", { stopReason: "error", errorMessage: "429" }), {}],
    ["prose", async () => answer("I think it's fine"), {}],
    ["no model", async () => answer('{"outcome":"allow"}'), { sessionModel: undefined }],
    ["a model that does not exist", async () => answer('{"outcome":"allow"}'), { config: { ...defaultConfig().reviewer, model: "x/y" } }],
    ["a missing policy file", async () => answer('{"outcome":"allow"}'), { config: { ...defaultConfig().reviewer, policyFile: "/nope" } }],
  ])("never allows on %s", async (_name, complete, over) => {
    expect((await review(complete, over)).ok).toBe(false);
  });

  it("gives up after the timeout, and tells a cancelled call apart", async () => {
    const hang: CompleteFn = (_m, _c, options) =>
      new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const slow = await review(hang, { config: { ...defaultConfig().reviewer, timeoutMs: 20 } });
    expect(slow).toMatchObject({ ok: false, failure: expect.stringContaining("no answer within") });
    const cancelled = await review(hang, { signal: AbortSignal.timeout(20) });
    expect(cancelled).toMatchObject({ ok: false, cancelled: true });
  });
});
