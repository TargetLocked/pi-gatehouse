import { mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SessionEntry, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import type { PromptAnswer, PromptRequest } from "../../src/approval/queue";
import type { AuditRecord } from "../../src/audit/log";
import { defaultConfig, type GatehouseConfig } from "../../src/config";
import { Gate } from "../../src/gate";
import type { CheckAccess } from "../../src/reviewer/checks";
import type { ReviewRequest, ReviewResult } from "../../src/reviewer/review";
import type { SandboxRunner, SandboxStatus } from "../../src/sandbox/host";
import { canWrite } from "../../src/sandbox/policy";
import { type Role, SharedState } from "../../src/shared";
import type { DecisionRecord } from "../../src/reviewer/transcript";
import { folder, returned, rule, said, wrote } from "./helpers";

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
  history?: SessionEntry[];
  tools?: { name: string; source?: string; parameters?: unknown }[];
}

function setup(options: Setup = {}) {
  const cwd = folder({ "a.txt": "a" });
  mkdirSync(join(cwd, "agent"));
  const reviews: ReviewRequest[] = [];
  const prompts: PromptRequest[] = [];
  const log: AuditRecord[] = [];
  const wrapped: string[] = [];
  const decisions: DecisionRecord[] = [];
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
    history: () => [said("the user's own words")],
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
    ctx: { cwd, hasUI: false, sessionManager: { getBranch: () => options.history ?? [] } } as never,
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
    recordDecision: (decision) => decisions.push(decision),
  });
  let n = 0;
  const call = async (toolName: string, input: Record<string, unknown>, ids: { id?: string; parent?: string; signal?: AbortSignal } = {}) => {
    const event = { type: "tool_call", toolCallId: ids.id ?? `c${++n}`, parentToolCallId: ids.parent, toolName, input };
    const result = await gate.onToolCall(event as unknown as ToolCallEvent, ids.signal);
    return { blocked: result?.block === true, reason: result?.reason ?? "", terminate: result?.terminate, input, record: log.at(-1) };
  };
  return { gate, shared, call, reviews, prompts, log, wrapped, decisions, cwd };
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

  it("tells the agent only what holds in this session", async () => {
    const { gate, shared } = setup();
    const normal = await gate.describeLimits();
    expect(normal).toMatch(/tell the user what you need and why, and let them decide/);
    expect(normal).toMatch(/unsandboxed: true/);
    expect(normal).not.toMatch(/away|Nobody/);
    shared.mode = "unattended";
    const unattended = await gate.describeLimits();
    expect(unattended).toMatch(/The user is away/);
    expect(unattended).toMatch(/list at the end what was denied/);
    expect(unattended).not.toMatch(/unsandboxed: true|let them decide/);
    shared.mode = "off";
    expect(await gate.describeLimits()).toBe("");

    const alone = await setup({ role: "detached" }).gate.describeLimits();
    expect(alone).toMatch(/Nobody can answer/);
    expect(alone).not.toMatch(/unsandboxed: true|let them decide|away/);
    const broken = await setup({ sandbox: { state: "unavailable", reason: "x" } }).gate.describeLimits();
    expect(broken).toMatch(/denied permission/);
    expect(broken).not.toMatch(/sandbox/);
  });

  it("keeps the agent's text the same when a rule changes", async () => {
    const { gate } = setup();
    const before = await gate.describeLimits();
    gate.addRule({ surface: "hosts", pattern: "example.com" }, "allow", false);
    gate.addRule({ surface: "read", pattern: "~/.ssh" }, "deny", false);
    expect(await gate.describeLimits()).toBe(before);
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
  it("reviews an identical call once, and shows the script and how its calls ended", async () => {
    const t = setup();
    await t.call("codemode", { code: "SCRIPT" }, { id: "p" });
    await t.call("bash", { command: "a" }, { id: "p/1", parent: "p" });
    t.gate.noteOutcome("p/1", false);
    t.gate.endCall("p/1");
    expect((await t.call("bash", { command: "a" }, { id: "p/2", parent: "p" })).record).toMatchObject({ reused: true });
    await t.call("bash", { command: "b" }, { id: "p/3", parent: "p" });
    expect(t.reviews).toHaveLength(2);
    expect(t.reviews[1]?.action.script).toEqual({ source: "SCRIPT", calls_so_far: ["bash a: ok", "bash a: not finished"] });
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

describe("what later reviews are told", () => {
  it("records denials and what you decided, but not what ran without you", async () => {
    const t = setup({
      config: rules(rule("tools", "no", "deny"), rule("tools", "ok", "allow"), rule("tools", "ask", "ask"), rule("tools", "ask2", "ask")),
      review: () => "deny",
      answer: ({ tool }) => (tool === "ask" ? { choice: "deny", note: "not  now,\ntoken=abc" } : { choice: "once" }),
    });
    for (const [i, tool] of ["no", "ok", "auto", "ask", "ask2"].entries()) await t.call(tool, {}, { id: `c${i}` });
    expect(t.decisions).toEqual([
      { callId: "c0", decision: "deny", by: "rule" },
      { callId: "c2", decision: "deny", by: "reviewer" },
      { callId: "c3", decision: "deny", by: "user", note: "not  now,\ntoken=abc" },
      { callId: "c4", decision: "allow", by: "user", scope: "once" },
    ]);
  });

  it("records an approval after a denial once, when you give it", async () => {
    const t = setup({ review: () => "deny" });
    await t.call("bash", { command: "a" }, { id: "c1" });
    t.gate.approveLast();
    await t.call("bash", { command: "a" }, { id: "c2" });
    expect(t.decisions).toEqual([
      { callId: "c1", decision: "deny", by: "reviewer" },
      { callId: "c1", decision: "allow", by: "user", scope: "after-denial" },
    ]);
  });

  it("records only your own answers about a script's calls", async () => {
    const t = setup({ config: rules(rule("tools", "x", "ask")), review: () => "deny", answer: () => ({ choice: "deny", note: "no" }) });
    await t.call("codemode", { code: "" }, { id: "p" });
    await t.call("bash", { command: "a" }, { id: "p/1", parent: "p" });
    await t.call("x", {}, { id: "p/2", parent: "p" });
    await t.call("x", {}, { id: "p/3", parent: "p" });
    expect(t.decisions).toEqual([
      { callId: "p/2", decision: "deny", by: "user", note: "no", nested: { parentId: "p", what: expect.stringMatching(/^x/) } },
    ]);
  });

  it("numbers the call and names the ones made with it that have not finished", async () => {
    const history = [
      said("go"),
      wrote("", ["a", "bash", { command: "ls" }]),
      returned("a", "fine"),
      wrote("", ["w", "write", { path: "x.py" }], ["b", "bash", { command: "python x.py" }]),
    ];
    const t = setup({ history });
    await t.call("bash", { command: "python x.py" }, { id: "b" });
    expect(t.reviews[0]?.action).toMatchObject({ call: "5", not_finished: ["4"] });
  });

  it("gives one word for the sandbox, and what your rules deny", async () => {
    const t = setup({
      config: rules(
        rule("read", "~/.ssh", "deny"),
        rule("read", "~/.config", "deny"),
        rule("read", "~/.config/app", "allow"),
        rule("read", "./asks", "ask"),
        rule("hosts", "*.bad.io", "deny"),
      ),
    });
    await t.call("bash", { command: "ls", timeout: null });
    await t.call("bash", { command: "ls", unsandboxed: true, justification: "why" });
    const [inside, outside] = t.reviews.map(({ action }) => action);
    expect(inside).toMatchObject({
      arguments: { command: "ls" },
      sandbox: "on",
      user_denies: { read: ["~/.ssh", "~/.config (except ~/.config/app)"], hosts: ["*.bad.io"] },
    });
    expect(inside?.arguments).not.toHaveProperty("timeout");
    expect(outside).toMatchObject({ arguments: { justification: "why" }, sandbox: "bypass_requested" });
    const plain = setup();
    await plain.call("x", {});
    expect(plain.reviews[0]?.action).not.toHaveProperty("user_denies");
    expect(plain.reviews[0]?.action).not.toHaveProperty("sandbox");
  });
});

describe("what the reviewer may open", () => {
  const access = async (t: ReturnType<typeof setup>, input: Record<string, unknown>) => {
    await t.call("bash", input, { id: "me" });
    return t.reviews.at(-1)?.access as CheckAccess;
  };

  it("follows your read rules, and takes `auto` and `ask` for a no", async () => {
    const t = setup({ config: rules(rule("read", "./secret", "deny"), rule("read", "./asks", "ask"), rule("read", "/opt/open", "allow")) });
    const { refuse } = await access(t, { command: "cat secret/a asks/b .env /etc/hosts /opt/open/x" });
    for (const path of ["a.txt", "sub/b"]) expect(refuse(join(t.cwd, path))).toBeUndefined();
    for (const path of ["secret/a", "asks/b", ".env"]) expect(refuse(join(t.cwd, path))).toMatch(/rules keep it closed/);
    expect(refuse("/opt/open/y")).toBeUndefined();
    expect(refuse("/etc/hosts")).toBeUndefined();
    expect(refuse("/etc/passwd")).toMatch(/does not spell out/);
    expect(refuse("/etc")).toMatch(/does not spell out/);
  });

  it("follows links before it looks at the rules", async () => {
    const outside = folder({ "x.txt": "x" });
    const t = setup({ config: rules(rule("read", "./secret", "deny")) });
    symlinkSync(join(outside, "x.txt"), join(t.cwd, "out"));
    mkdirSync(join(t.cwd, "secret"));
    symlinkSync(join(t.cwd, "secret"), join(t.cwd, "in"));
    const { refuse } = await access(t, { command: "true" });
    expect(refuse(join(t.cwd, "out"))).toMatch(/does not spell out/);
    expect(refuse(join(t.cwd, "in/a"))).toMatch(/rules keep it closed/);
    expect((await access(t, { command: "cat out" })).refuse(join(t.cwd, "out"))).toBeUndefined();
  });

  it("opens the file of a skill you ran", async () => {
    const t = setup({ history: [said('<skill name="s" location="/skills/s/SKILL.md">\nbody\n</skill>')] });
    const { refuse } = await access(t, { command: "true" });
    expect(refuse("/skills/s/SKILL.md")).toBeUndefined();
    expect(refuse("/skills/s/other")).toBeDefined();
  });

  it("knows about a cleared change that has not happened yet", async () => {
    const t = setup({ config: rules(rule("write", "./closed", "deny")) });
    await t.call("write", { path: "new.py", content: "print(1)" }, { id: "w" });
    await t.call("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }, { id: "e" });
    await t.call("write", { path: "closed/x", content: "no" }, { id: "no" });
    const { pendingChange } = await access(t, { command: "python new.py" });
    expect(pendingChange(join(t.cwd, "new.py"))).toEqual({ call: "Another write call", content: "print(1)" });
    expect(pendingChange(join(t.cwd, "a.txt"))).toMatchObject({ change: expect.stringContaining("newText") });
    expect(pendingChange(join(t.cwd, "closed/x"))).toBeUndefined();
    t.gate.endCall("w");
    expect(pendingChange(join(t.cwd, "new.py"))).toBeUndefined();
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
    shared.sessions.set("child", { id: "child", role: "child", presenter: () => undefined, history: () => [], decideHost: () => ({ allow: false, reason: "no" }) });
    expect(shared.decideHost({ host: "a.com" }).allow).toBe(false);
  });
});
