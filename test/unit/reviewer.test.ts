import type { AssistantMessage } from "@earendil-works/pi-ai";
import { completeSimple, getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";

import { defaultConfig } from "../../src/config";
import { parseAssessment } from "../../src/reviewer/assessment";
import { CircuitBreaker } from "../../src/reviewer/breaker";
import type { CheckAccess } from "../../src/reviewer/checks";
import { buildSystemPrompt, buildUserMessage, loadBundledPrompts, type PlannedAction, type ReviewContext } from "../../src/reviewer/prompt";
import { type CompleteFn, moveCacheMarker, Reviewer, type ReviewRequest } from "../../src/reviewer/review";
import { collectTranscript } from "../../src/reviewer/transcript";
import { folder, said, wrote } from "./helpers";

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
  const textOf = (context: ReviewContext, about: PlannedAction) => buildUserMessage(context, about, 10_000).blocks.join("");

  it("fills in the policy and leaves no placeholder", () => {
    const text = buildSystemPrompt(files, "MY POLICY $&", "EXTRA");
    expect(text).toContain("MY POLICY $&");
    expect(text).toContain("EXTRA");
    expect(text).not.toContain("{{");
    expect(text).toContain("You cannot run commands");
    const checking = buildSystemPrompt(files, "", undefined, 3);
    expect(checking).toContain("at most 3 rounds");
    expect(checking).not.toMatch(/\{\{|You cannot run commands/);
  });

  it("labels what a parent agent wrote as untrusted", () => {
    const history = [said("delete it all")];
    const mine = textOf({ transcript: collectTranscript(history) }, action);
    expect(mine).toContain('<user id="1">delete it all</user>');
    const theirs = textOf({ transcript: collectTranscript(history, { writtenBy: "agent" }), subagent: true }, action);
    expect(theirs).toContain('<parent_agent id="s1">delete it all</parent_agent>');
    expect(theirs).not.toContain("<user");
  });

  it("cuts huge arguments but keeps both ends", () => {
    const text = textOf(
      { transcript: collectTranscript([]) },
      { ...action, arguments: { content: `START${"x".repeat(50_000)}END` } },
    );
    expect(text.length).toBeLessThan(20_000);
    expect(text).toContain("START");
    expect(text).toContain("END");
  });

  it("repeats its settled start in the next review", () => {
    const history = Array.from({ length: 25 }, (_, i) => said(`message ${i}`));
    const first = buildUserMessage({ transcript: collectTranscript(history) }, action, 60_000);
    const next = buildUserMessage({ transcript: collectTranscript([...history, said("more")]) }, { ...action, cwd: "/x" }, 60_000);
    expect(first.settled).toBe(7); // The introduction and 24 messages, four in a block.
    expect(next.blocks.slice(0, 7)).toEqual(first.blocks.slice(0, 7));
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
    ["an empty reply", async () => answer(""), {}],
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

  describe("with checks", () => {
    const cwd = folder({ "x.py": "print('hello')" });
    const access: CheckAccess = {
      cwd,
      home: "/home/me",
      refuse: (path) => (path.startsWith(cwd) ? undefined : "it is closed"),
      pendingChange: () => undefined,
    };
    const look = (...paths: string[]) =>
      answer("", {
        content: paths.map((path, i) => ({ type: "toolCall", id: `t${i}`, name: "read_file", arguments: { path } })),
        stopReason: "toolUse",
      });
    /** Plays the replies in order and keeps what was asked. */
    const script = (...replies: AssistantMessage[]) => {
      const asked: Parameters<CompleteFn>[1][] = [];
      const complete: CompleteFn = async (_model, context) => {
        asked.push(context);
        return replies[Math.min(asked.length, replies.length) - 1] as AssistantMessage;
      };
      return { asked, complete };
    };

    it("hands over what it asked for, then takes the answer", async () => {
      const { asked, complete } = script(look("x.py", "/etc/passwd"), answer('{"outcome":"allow"}'));
      const onUsage = vi.fn();
      const result = await review(complete, { access, onUsage });
      expect(result).toMatchObject({ ok: true, checks: ["read_file x.py", "read_file /etc/passwd"] });
      expect(onUsage).toHaveBeenCalledTimes(2);
      const [, , file, closed] = asked[1]?.messages ?? [];
      expect(JSON.stringify(file)).toContain("print('hello')");
      expect(closed).toMatchObject({ role: "toolResult", isError: true });
      expect(JSON.stringify(closed)).toContain("it is closed");
    });

    it("says when no checks are left, and fails when it still never answers", async () => {
      const { asked, complete } = script(look("x.py"));
      expect(await review(complete, { access })).toMatchObject({ ok: false, failure: expect.stringContaining("more checks") });
      expect(asked).toHaveLength(5);
      expect(JSON.stringify(asked[2])).not.toContain("no checks left");
      expect(JSON.stringify(asked[3])).toContain("no checks left");
      expect(JSON.stringify(asked[3])).not.toContain("Not done");
      expect(JSON.stringify(asked[4])).toContain("Not done: no checks are left");
    });

    it("offers none without access or with checkRounds 0", async () => {
      const { asked, complete } = script(answer('{"outcome":"allow"}'));
      await review(complete);
      await review(complete, { access, config: { ...defaultConfig().reviewer, checkRounds: 0 } });
      await review(complete, { access });
      expect(asked.map(({ tools }) => tools?.length)).toEqual([undefined, undefined, 3]);
    });
  });
});

describe("moveCacheMarker", () => {
  const marker = { type: "ephemeral" };
  const block = (text: string, marked = false) => ({ type: "text", text, ...(marked ? { cache_control: marker } : {}) });

  it("moves the marker from the end to the last settled block", () => {
    const payload = { messages: [{ role: "user", content: [block("a"), block("b"), block("c", true)] }] };
    expect(moveCacheMarker(payload, 2)).toBe(payload);
    expect(payload.messages[0]?.content).toEqual([block("a"), block("b", true), block("c")]);
  });

  it("leaves a payload without a marker, or with nothing settled, alone", () => {
    expect(moveCacheMarker({ messages: [{ role: "user", content: [block("a"), block("b")] }] }, 1)).toBeUndefined();
    expect(moveCacheMarker({ messages: [{ role: "user", content: [block("a", true)] }] }, 0)).toBeUndefined();
    expect(moveCacheMarker({ input: [] }, 1)).toBeUndefined();
  });

  it("fits what Pi sends to Anthropic", async () => {
    let sent: any;
    const context = { systemPrompt: "s", messages: [{ role: "user" as const, content: [block("a"), block("b")] as never, timestamp: 0 }] };
    const model = { ...getModel("anthropic", "claude-haiku-4-5"), baseUrl: "http://127.0.0.1:9" };
    await completeSimple(model, context, {
      apiKey: "k",
      maxRetries: 0,
      onPayload: (payload) => {
        sent = moveCacheMarker(payload, 1);
        throw new Error("stop here");
      },
    }).catch(() => {});
    expect(sent.messages[0].content.map((part: any) => Boolean(part.cache_control))).toEqual([true, false]);
  });
});
