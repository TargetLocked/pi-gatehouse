import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import type { PromptAnswer, PromptRequest } from "../../src/approval/queue";
import type { AuditRecord } from "../../src/audit/log";
import { defaultConfig, type GatehouseConfig } from "../../src/config";
import { Gate } from "../../src/gate";
import type { ReviewRequest, ReviewResult } from "../../src/reviewer/review";
import type { SandboxRunner, SandboxStatus } from "../../src/sandbox/host";
import { canWrite } from "../../src/sandbox/policy";
import { type Role, SharedState } from "../../src/shared";
import { folder, rule } from "./helpers";

type Verdict = "allow" | "deny" | "fail";
interface Setup {
  config?: Partial<GatehouseConfig>;
  role?: Role;
  /** Whether you sit at a screen. */
  screen?: boolean;
  answer?: (request: PromptRequest) => PromptAnswer | Promise<PromptAnswer>;
  review?: (request: ReviewRequest) => Verdict | Promise<Verdict>;
  sandbox?: SandboxStatus;
  ownsBash?: boolean;
  tools?: { name: string; source?: string; parameters?: unknown }[];
}

function setup(options: Setup = {}) {
  const cwd = folder({ "a.txt": "a" });
  mkdirSync(join(cwd, "agent"));
  const reviews: ReviewRequest[] = [];
  const prompts: PromptRequest[] = [];
  const log: AuditRecord[] = [];
  const wrapped: string[] = [];
  const status = options.sandbox ?? { state: "ready" };
  const sandbox: SandboxRunner = {
    status,
    scratchDir: "/tmp/scratch",
    start: async () => status,
    stop: async () => {},
    wrap: async (command) => {
      wrapped.push(command);
      return { id: "1", command: `SANDBOX ${command}`, violations: () => [], release: () => {} };
    },
  };
  const shared = new SharedState(sandbox, {});
  shared.sessions.set("main", {
    id: "main",
    role: "main",
    messages: () => [{ role: "user", content: "the user's own words" }],
    decideHost: () => ({ allow: true }),
    presenter: () =>
      options.screen === false
        ? undefined
        : async (view) => {
            const request = view.pending()[0]?.request as PromptRequest;
            prompts.push(request);
            return { answer: await (options.answer?.(request) ?? { choice: "once" }) };
          },
  });
  const config = { ...defaultConfig(), ...options.config };
  const gate = new Gate({
    ctx: { cwd, hasUI: false, sessionManager: { buildSessionProjection: () => ({ messages: [] }) } } as never,
    sessionId: "s",
    role: options.role ?? "main",
    loaded: { config, issues: [], globalFile: join(cwd, "agent/config.json"), projectFile: "" },
    agentDir: join(cwd, "agent"),
    shared,
    reviewer: {
      review: async (request: ReviewRequest): Promise<ReviewResult> => {
        reviews.push(request);
        const outcome = await (options.review?.(request) ?? "allow");
        if (outcome === "fail") return { ok: false, failure: "no answer", ms: 1 };
        const assessment = { outcome, modelOutcome: outcome, riskLevel: "low", userAuthorization: "high", rationale: "because" } as const;
        return { ok: true, model: "p/m", ms: 1, assessment };
      },
    } as never,
    audit: { write: (record: AuditRecord) => log.push(record) } as never,
    tools: () =>
      [{ name: "bash" }, { name: "read", source: "builtin" }, { name: "codemode", source: "builtin" }, ...(options.tools ?? [])].map(
        ({ source = "ext", ...tool }: { name: string; source?: string }) => ({ description: "", ...tool, sourceInfo: { source } }),
      ) as never,
    ownsBash: () => options.ownsBash ?? true,
    home: cwd,
  });
  let n = 0;
  const call = async (toolName: string, input: Record<string, unknown>, ids: { id?: string; parent?: string; signal?: AbortSignal } = {}) => {
    const event = { type: "tool_call", toolCallId: ids.id ?? `c${++n}`, parentToolCallId: ids.parent, toolName, input };
    const result = await gate.onToolCall(event as unknown as ToolCallEvent, ids.signal);
    return { blocked: result?.block === true, reason: result?.reason ?? "", terminate: result?.terminate, input, record: log.at(-1) };
  };
  return { gate, shared, call, reviews, prompts, log, wrapped, cwd };
}
const rules = (...list: GatehouseConfig["rules"]): Partial<GatehouseConfig> => ({ rules: list });

describe("who decides", () => {
  it("leaves an allow rule and a deny rule final, without a review", async () => {
    const t = setup({ config: rules(rule("tools", "x", "allow"), rule("tools", "y", "deny")) });
    expect((await t.call("x", {})).record).toMatchObject({ decision: "allow", source: "rule" });
    const denied = await t.call("y", {});
    expect(denied).toMatchObject({ blocked: true, record: { source: "rule" } });
    expect(denied.reason).toContain('tools "y": deny');
    expect(t.reviews).toHaveLength(0);
    expect(t.prompts).toHaveLength(0);
  });

  it("sends a call no rule matches to the reviewer alone", async () => {
    const t = setup({ review: ({ action }) => (JSON.stringify(action).includes("rm") ? "deny" : "allow") });
    expect((await t.call("bash", { command: "ls" })).record).toMatchObject({ decision: "allow", source: "auto", sandbox: "on" });
    expect(await t.call("bash", { command: "rm" })).toMatchObject({ blocked: true, record: { source: "auto", reason: "because" } });
    expect(t.prompts).toHaveLength(0);
  });

  it("asks you on an ask rule, with the advice next to it", async () => {
    const t = setup({
      config: rules(rule("tools", "x", "ask")),
      answer: async ({ advice }) => ((await advice)?.ok ? { choice: "deny", note: "not now" } : { choice: "once" }),
    });
    const result = await t.call("x", {});
    expect(result.reason).toBe("The user denied this call and said: not now");
    expect(result.record).toMatchObject({ source: "manual", manual: { choice: "deny", followedAdvice: false }, review: { outcome: "allow" } });
  });

  it("asks you when the reviewer fails, and denies when nobody can answer", async () => {
    const asked = setup({ review: () => "fail" });
    expect((await asked.call("x", {})).record).toMatchObject({ decision: "allow", source: "manual", review: { failure: "no answer" } });
    const alone = setup({ review: () => "fail", screen: false });
    expect(await alone.call("x", {})).toMatchObject({ blocked: true, record: { source: "unanswered" } });
  });

  it("asks you for everything open when the reviewer is off", async () => {
    const t = setup({ config: { reviewer: { ...defaultConfig().reviewer, enabled: false } } });
    expect((await t.call("x", {})).record).toMatchObject({ source: "manual" });
    expect(t.reviews).toHaveLength(0);
  });

  it("takes the strictest of the tool and its targets", async () => {
    const t = setup({ config: rules(rule("tools", "read", "allow"), rule("read", "~/secret", "deny"), rule("read", "/etc", "ask")) });
    expect((await t.call("read", { path: "secret/x" })).blocked).toBe(true);
    await t.call("read", { path: "/etc/hosts" });
    expect(t.prompts).toHaveLength(1);
    expect((await t.call("read", { path: "/usr/x" })).record).toMatchObject({ source: "rule", decision: "allow" });
  });

  it("obeys the session's mode", async () => {
    const t = setup({ config: rules(rule("tools", "y", "deny")) });
    t.shared.mode = "prompt";
    expect((await t.call("x", {})).record).toMatchObject({ source: "manual" });
    expect((await t.call("y", {})).blocked).toBe(true);
    t.shared.mode = "off";
    expect((await t.call("y", {})).record).toMatchObject({ decision: "allow", source: "off" });
  });

  it("denies at once what would ask you in unattended mode, and decides the rest as usual", async () => {
    const t = setup({
      config: rules(rule("tools", "ask", "ask"), rule("tools", "ok", "allow"), rule("tools", "no", "deny")),
      review: ({ action }) => (JSON.stringify(action).includes("bad") ? "fail" : "allow"),
    });
    t.shared.mode = "unattended";
    const denied = await t.call("ask", {});
    expect(denied).toMatchObject({ blocked: true, terminate: undefined, record: { source: "unanswered" } });
    expect(denied.reason).toMatch(/the user is away[\s\S]*tools "ask": ask[\s\S]*list at the end/);
    expect(t.reviews).toHaveLength(0);
    expect((await t.call("bash", { command: "id", unsandboxed: true })).record).toMatchObject({ source: "unanswered" });
    expect((await t.call("x", { bad: 1 })).record).toMatchObject({ source: "unanswered", review: { failure: "no answer" } });
    expect((await t.call("x", {})).record).toMatchObject({ decision: "allow", source: "auto" });
    expect((await t.call("ok", {})).record).toMatchObject({ decision: "allow", source: "rule" });
    expect((await t.call("no", {})).record).toMatchObject({ decision: "deny", source: "rule" });
    expect(t.prompts).toHaveLength(0);

    // Back at the screen, what was denied can still be approved.
    await t.call("ask", { n: 1 });
    t.shared.mode = "normal";
    expect(t.gate.approveLast().ok).toBe(true);
    expect((await t.call("ask", { n: 1 })).record).toMatchObject({ decision: "allow", source: "manual" });
    await t.call("ask", { n: 2 });
    expect(t.prompts).toHaveLength(1);
  });

  it("tells the agent that nobody is there in unattended mode", () => {
    const { gate, shared } = setup();
    expect(gate.describeLimits()).toMatch(/unsandboxed: true/);
    expect(gate.describeLimits()).not.toMatch(/away/);
    shared.mode = "unattended";
    expect(gate.describeLimits()).toMatch(/The user is away/);
    expect(gate.describeLimits()).not.toMatch(/unsandboxed: true/);
  });

  it("keeps an unattended job going until twenty calls in a row are denied", async () => {
    const t = setup({ config: rules(rule("tools", "ask", "ask"), rule("tools", "ok", "allow")), review: () => "deny" });
    t.shared.mode = "unattended";
    const run = async (n: number) => {
      const stops = [];
      for (let i = 0; i < n; i++) stops.push((await t.call(i % 2 ? "x" : "ask", { i })).terminate ?? false);
      return stops;
    };
    expect(await run(19)).not.toContain(true);
    await t.call("ok", {});
    expect((await run(20)).indexOf(true)).toBe(19);
    expect(t.prompts).toHaveLength(0);
  });

  it("stops a run of denials: you decide next, or the agent has to stop", async () => {
    const t = setup({ review: () => "deny" });
    for (let i = 0; i < 3; i++) expect((await t.call("x", { i })).record).toMatchObject({ source: "auto" });
    expect((await t.call("x", { i: 4 })).record).toMatchObject({ source: "manual" });
    expect((await t.call("x", { i: 5 })).record).toMatchObject({ source: "auto" });

    const alone = setup({ review: () => "deny", screen: false });
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await alone.call("x", { i }));
    expect(results.map(({ terminate }) => terminate)).toEqual([undefined, undefined, true]);
  });
});

describe("answers that last", () => {
  it("adds a session rule that settles the next call", async () => {
    const t = setup({ config: rules(rule("tools", "x", "ask")), answer: () => ({ choice: "session" }) });
    await t.call("x", {});
    expect((await t.call("x", {})).record).toMatchObject({ source: "rule", decision: "allow" });
    expect(t.prompts).toHaveLength(1);
  });

  it("offers rules for every open target, and none for a sandbox bypass", async () => {
    const t = setup({ config: rules(rule("read", "/etc", "ask"), rule("read", "/opt", "ask")) });
    await t.call("read", { path: "/etc/a" });
    await t.call("bash", { command: "id", unsandboxed: true });
    expect(t.prompts.map(({ offers }) => offers)).toEqual([[{ surface: "read", pattern: "/etc/a" }], []]);
  });

  it("lets the last denied call through once, but not past a deny rule", async () => {
    const t = setup({ config: rules(rule("tools", "y", "deny")), review: () => "deny" });
    expect(t.gate.approveLast().ok).toBe(false);
    await t.call("bash", { command: "a", timeout: 5 });
    expect(t.gate.approveLast().ok).toBe(true);
    expect((await t.call("bash", { command: "b" })).blocked).toBe(true);
    expect((await t.call("bash", { command: "a", timeout: 9 })).record).toMatchObject({ source: "manual", decision: "allow" });
    expect((await t.call("bash", { command: "a" })).blocked).toBe(true);
    await t.call("y", {});
    expect(t.gate.approveLast().ok).toBe(false);
  });

  it("explains which rule applies, for tools and for bash", () => {
    const { gate } = setup({ config: rules(rule("read", "~/secret", "deny"), rule("hosts", "a.com", "allow")) });
    expect(gate.explainRule({ surface: "read", pattern: "secret/x" })).toMatch(/read "~\/secret": deny \(global\)[\s\S]*bash cannot read it/);
    expect(gate.explainRule({ surface: "hosts", pattern: "a.com" })).toContain("bash can reach it");
    expect(gate.explainRule({ surface: "write", pattern: "new.txt" })).toMatch(/no rule matches[\s\S]*bash can write it/);
  });

  it("never offers to open the protected files", () => {
    const { gate, cwd } = setup();
    expect(gate.checkRule({ surface: "write", pattern: join(cwd, ".pi/gatehouse.json") })).toMatch(/stay closed/);
    expect(gate.checkRule({ surface: "hosts", pattern: "https://x" })).toMatch(/scheme/);
    expect(gate.checkRule({ surface: "write", pattern: "~/ok" })).toBeUndefined();
  });
});

describe("shell commands", () => {
  it("keeps the shared temp folder closed, and Pi's code in it whatever the rules say", () => {
    const code = join(tmpdir(), "jiti/src-gate.1.mjs");
    const { gate } = setup();
    expect(canWrite(gate.filesystem(), join(tmpdir(), "x"))).toBe(false);
    const open = setup({ config: rules(rule("write", tmpdir(), "allow")) }).gate;
    expect(canWrite(open.filesystem(), join(tmpdir(), "x"))).toBe(true);
    expect(canWrite(open.filesystem(), code)).toBe(false);
    expect(open.policy.isProtected(code)).toBe(true);
  });

  it("runs sandboxed unless the call was cleared to leave", async () => {
    const t = setup();
    await t.call("bash", { command: "ls" }, { id: "in" });
    await t.call("bash", { command: "id", unsandboxed: true, justification: "why" }, { id: "out" });
    expect(t.gate.runMode("in", "ls")).toBe("sandboxed");
    expect(t.gate.runMode("out", "id")).toBe("direct");
    expect(() => t.gate.runMode("out", "id; rm -rf ~")).toThrow(/changed this command/);
    expect(t.gate.runMode("never-seen", "x")).toBe("sandboxed");
    expect(t.prompts[0]?.reasons[0]).toContain("outside the sandbox");
    expect(t.log.at(-1)).toMatchObject({ sandbox: "bypassed" });
  });

  it("asks when the sandbox cannot start", async () => {
    const t = setup({ sandbox: { state: "unavailable", reason: "no bwrap" } });
    await t.call("bash", { command: "ls" });
    expect(t.prompts[0]?.reasons[0]).toContain("no bwrap");
    expect(t.log.at(-1)).toMatchObject({ sandbox: "unavailable", source: "manual" });
  });

  it("asks when another extension took over bash, or a rule does not fit the sandbox", async () => {
    const taken = setup({ ownsBash: false });
    await taken.call("bash", { command: "ls" });
    expect(taken.prompts[0]?.reasons[0]).toContain("another extension");
    const misfit = setup({ config: rules(rule("read", "**/[x]*", "deny")) });
    await misfit.call("bash", { command: "ls" });
    expect(misfit.prompts[0]?.reasons[0]).toContain("without the sandbox");
  });

  it("rewrites a mapped third-party command and leaves an unmapped one to you", async () => {
    const parameters = { properties: { command: { type: "string" } } };
    const mapped = setup({ config: { toolArguments: { run: { read: [], write: [], host: [], command: "command" } } }, tools: [{ name: "run", parameters }] });
    expect((await mapped.call("run", { command: "ls" })).input.command).toBe("SANDBOX ls");
    const unmapped = setup({ tools: [{ name: "run", parameters }] });
    expect((await unmapped.call("run", { command: "ls" })).input.command).toBe("ls");
    expect(unmapped.prompts[0]?.reasons[0]).toContain("toolArguments");
  });
});

describe("scripts", () => {
  it("reviews an identical call once, and shows the script and its results", async () => {
    const t = setup();
    await t.call("codemode", { code: "SCRIPT" }, { id: "p" });
    await t.call("bash", { command: "a" }, { id: "p/1", parent: "p" });
    t.gate.noteResult("p/1", "output of a", false);
    t.gate.endCall("p/1");
    expect((await t.call("bash", { command: "a" }, { id: "p/2", parent: "p" })).record).toMatchObject({ reused: true });
    await t.call("bash", { command: "b" }, { id: "p/3", parent: "p" });
    expect(t.reviews).toHaveLength(2);
    expect(t.reviews[1]?.action.script).toEqual({ source: "SCRIPT", results_so_far: [expect.stringContaining("output of a")] });
  });

  it("allows a repeat again only when you do", async () => {
    const t = setup({ config: rules(rule("tools", "x", "ask"), rule("tools", "codemode", "allow")), review: () => "deny" });
    await t.call("codemode", { code: "" }, { id: "p" });
    await t.call("x", {}, { id: "p/1", parent: "p" });
    await t.call("x", {}, { id: "p/2", parent: "p" });
    expect(t.prompts).toHaveLength(2);
    await t.call("bash", { command: "a" });
    t.gate.approveLast();
    expect((await t.call("bash", { command: "a" }, { id: "p/3", parent: "p" })).blocked).toBe(false);
    expect((await t.call("bash", { command: "a" }, { id: "p/4", parent: "p" })).blocked).toBe(true);
  });

  it("withdraws a question when the script ends", async () => {
    const t = setup({ config: rules(rule("tools", "x", "ask")), answer: () => new Promise(() => {}) });
    await t.call("codemode", { code: "" }, { id: "p" });
    const waiting = t.call("x", {}, { id: "p/1", parent: "p" });
    await new Promise((r) => setTimeout(r, 5));
    t.gate.endCall("p");
    expect(await waiting).toMatchObject({ blocked: true, record: { source: "unanswered" } });
  });
});

describe("subagents", () => {
  it("shows the main session's messages to a child's reviewer and asks on your screen", async () => {
    const t = setup({ role: "child", config: rules(rule("tools", "x", "ask")) });
    await t.call("bash", { command: "ls" });
    expect(t.reviews[0]?.context.mainTranscript?.entries[0]?.text).toBe("the user's own words");
    expect(t.reviews[0]?.maxAuthorization).toBeUndefined();
    await t.call("x", {});
    expect(t.prompts[0]?.subagent).toBe(true);
  });

  it("trusts no authorization in a separate process, and asks nobody", async () => {
    const t = setup({ role: "detached", config: rules(rule("tools", "x", "ask")) });
    await t.call("bash", { command: "ls" });
    expect(t.reviews[0]?.maxAuthorization).toBe("unknown");
    expect((await t.call("x", {})).record).toMatchObject({ source: "unanswered" });
    expect(t.prompts).toHaveLength(0);
  });

  it("tells sessions apart by who started them", () => {
    const state = (env: NodeJS.ProcessEnv) => new SharedState({} as never, env);
    expect(state({}).roleOf("print")).toBe("main");
    expect(state({ PI_GATEHOUSE_PARENT: "1" }).roleOf("print")).toBe("detached");
    expect(state({ PI_GATEHOUSE_PARENT: "1" }).roleOf("rpc")).toBe("detached");
    expect(state({ PI_GATEHOUSE_PARENT: "1" }).roleOf("tui")).toBe("main");
    expect(setup().shared.roleOf("tui")).toBe("child");
  });

  it("opens a host only when every live session agrees", () => {
    const { shared } = setup();
    expect(shared.decideHost({ host: "a.com" }).allow).toBe(true);
    shared.sessions.set("child", { id: "child", role: "child", presenter: () => undefined, messages: () => [], decideHost: () => ({ allow: false, reason: "no" }) });
    expect(shared.decideHost({ host: "a.com" }).allow).toBe(false);
  });
});
