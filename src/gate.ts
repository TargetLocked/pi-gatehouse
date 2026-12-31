/**
 * One session's gate: every tool call passes through `decide`, in this order.
 *
 *   rules → deny or allow: final
 *         → ask: you decide, with the reviewer's advice next to the question
 *         → auto, or no rule: the reviewer decides alone
 *
 * A reviewer that fails turns into a question to you. When nobody can answer,
 * the call is denied.
 */

import { homedir } from "node:os";

import { join } from "node:path";

import type { ExtensionContext, ToolCallEvent, ToolCallEventResult, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";

import type { PromptAnswer, PromptRequest, RuleOffer } from "./approval/queue";
import type { AuditLog, CallRecord, ReviewRecord, RuleRecord, SandboxBlock } from "./audit/log";
import { brief } from "./audit/redact";
import { type CallShape, describeTarget, readCall, resolveToolPath } from "./call";
import { type LoadedConfig, saveRule } from "./config";
import { protectedPaths } from "./protect";
import { CircuitBreaker } from "./reviewer/breaker";
import type { PlannedAction } from "./reviewer/prompt";
import { type CheckAccess, namesPath, type PendingChange } from "./reviewer/checks";
import type { ModelRegistryLike, Reviewer, ReviewResult } from "./reviewer/review";
import { type CollectedTranscript, collectTranscript, type DecisionRecord, safeJson, truncateMiddle, withoutNulls } from "./reviewer/transcript";
import { formatHost, type HostTarget, hostOfUrl } from "./rules/hosts";
import { realPath } from "./rules/paths";
import { actionOf, describeRule, Policy } from "./rules/policy";
import { explainBlocks, findBlocks, HOST_REASON, isRelevant } from "./sandbox/blocks";
import { ignoreFile, ownIgnoreRules, placeholders } from "./sandbox/git";
import type { HostVerdict, WrappedCommand } from "./sandbox/host";
import { canWrite, type FilesystemPolicy, findGitFolders, gitCodePaths, isHidden, translatePolicy } from "./sandbox/policy";
import { filterFind, filterGrep } from "./search";
import type { Role, SharedState } from "./shared";
import { type Action, type DecisionSource, isStricter, type Rule, strictest } from "./types";

export interface GateOptions {
  ctx: ExtensionContext;
  sessionId: string;
  role: Role;
  loaded: LoadedConfig;
  agentDir: string;
  shared: SharedState;
  reviewer: Reviewer;
  audit: AuditLog;
  tools(): ToolInfo[];
  /** Whether the tool named `bash` is ours. */
  ownsBash(): boolean;
  /** Keep a decision in the session, for later reviews. */
  recordDecision?(decision: DecisionRecord): void;
  onUsage?(reply: AssistantMessage): void;
  home?: string;
}

/** What `decide` found out about a call, for the parts that run later. */
interface Call {
  id: string;
  parent?: string;
  tool: string;
  input: Record<string, unknown>;
  shape: CallShape;
  target: string;
  /** How a shell command may run. */
  run?: "sandboxed" | "direct";
  wrapped?: { command: WrappedCommand; fs: FilesystemPolicy };
  /** Whether it was cleared to run. */
  cleared?: boolean;
  /** The calls it made so far, and what became of them. */
  made: { id: string; what: string; outcome: string }[];
  /** For a script: verdicts by identical call. */
  verdicts: Map<string, Promise<Verdict>>;
  ended?: boolean;
}

/** One thing that had a say, with the rule behind it if there was one. */
interface Opinion {
  action: Action;
  why: string;
  rule?: Rule;
  /** A rule that would settle this next time. */
  offer?: RuleOffer;
}

interface Verdict {
  decision: "allow" | "deny";
  source: DecisionSource;
  /** For the log. */
  reason?: string;
  /** For the agent. */
  message?: string;
  terminate?: boolean;
  opinions: Opinion[];
  review?: ReviewResult;
  manual?: CallRecord["manual"];
  /** What you wrote with a denial, word for word. */
  note?: string;
}

export interface Denial {
  callId: string;
  parentId?: string;
  key: string;
  tool: string;
  target: string;
  reason: string;
  source: DecisionSource;
}

type ShellState =
  | { state: "sandboxed"; fs: FilesystemPolicy }
  | { state: "off"; why: string }
  | { state: "unavailable"; why: string }
  | { state: "bypass"; justification: string };

const REPORT_DELAY_MS = 100;
const CALLS_SHOWN = 50;
const PENDING_CHANGE_CAP = 8_000;
const DECIDED_BY: Partial<Record<DecisionSource, DecisionRecord["by"]>> = {
  rule: "rule",
  auto: "reviewer",
  manual: "user",
  unanswered: "nobody",
};
const AFTER_DENIAL = "approved after a denial";
const SAME_EFFECT =
  "Don't reach the same effect through another command, tool or script. You may continue with a clearly safer approach that avoids it.";
const ASK_USER = "If there is none, tell the user what you need and why, and let them decide.";
const CARRY_ON = "Continue with what does not need this call, and list at the end what was denied and why you wanted it.";
const STOP = "Too many calls were denied in a row. Stop here and report what is blocked.";

export class Gate {
  policy: Policy;
  readonly breaker = new CircuitBreaker();
  lastDenial: Denial | undefined;
  /** What the sandbox stopped lately, newest first, for `/gatehouse allow`. */
  recentBlocks: SandboxBlock[] = [];
  private readonly calls = new Map<string, Call>();
  private readonly gitFolders: string[];
  private readonly home: string;
  private ownIgnoreRules: { rules: string | undefined } | undefined;
  private loaded: LoadedConfig;

  constructor(private readonly options: GateOptions) {
    this.home = options.home ?? homedir();
    this.loaded = options.loaded;
    this.gitFolders = findGitFolders(options.ctx.cwd);
    this.policy = this.buildPolicy();
  }

  get config() {
    return this.loaded.config;
  }

  get role(): Role {
    return this.options.role;
  }

  useConfig(loaded: LoadedConfig): void {
    this.loaded = loaded;
    this.policy = this.buildPolicy();
  }

  private buildPolicy(): Policy {
    const { ctx, shared, agentDir } = this.options;
    return new Policy({
      cwd: ctx.cwd,
      home: this.home,
      ignoreCase: process.platform === "darwin",
      rules: this.config.rules,
      sessionRules: () => shared.sessionRules,
      protectedPaths: protectedPaths(agentDir, ctx.cwd),
    });
  }

  // ── The tool_call hook ───────────────────────────────────────────────────

  async onToolCall(event: ToolCallEvent, signal: AbortSignal | undefined): Promise<ToolCallEventResult | undefined> {
    const startedAt = Date.now();
    const input = event.input as Record<string, unknown>;
    const tool = this.options.tools().find(({ name }) => name === event.toolName);
    const shape = readCall(
      {
        name: event.toolName,
        builtin: tool?.sourceInfo.source === "builtin",
        parameters: tool?.parameters,
      },
      input,
      this.options.ctx.cwd,
      this.config.toolArguments,
    );
    const call: Call = {
      id: event.toolCallId,
      parent: event.parentToolCallId,
      tool: event.toolName,
      input: structuredClone(input),
      shape,
      target: describeTarget(event.toolName, input, shape),
      made: [],
      verdicts: new Map(),
    };
    this.calls.set(call.id, call);
    const parent = call.parent === undefined ? undefined : this.calls.get(call.parent);
    parent?.made.push({ id: call.id, what: `${call.tool} ${brief(call.target, 200)}`, outcome: "not finished" });

    const shell = shape.shell ? await this.shellState(call) : undefined;
    const { verdict, reused } = await this.verdictFor(call, tool, shell, signal);
    this.log(call, verdict, shell, reused, Date.now() - startedAt);
    this.keepDecision(call, verdict, reused);
    call.cleared = verdict.decision === "allow";

    if (verdict.decision === "deny") {
      if (verdict.source !== "unanswered" || !signal?.aborted) {
        this.lastDenial = {
          callId: call.id,
          parentId: call.parent,
          key: callKey(call),
          tool: call.tool,
          target: call.target,
          reason: verdict.reason ?? "",
          source: verdict.source,
        };
      }
      return { block: true, reason: verdict.message, ...(verdict.terminate ? { terminate: true } : {}) };
    }
    if (shell) {
      call.run = shell.state === "sandboxed" ? "sandboxed" : "direct";
      if (shape.shell?.kind === "mapped" && shell.state === "sandboxed") {
        const wrapped = await this.wrap(shape.shell.command, shell.fs, signal);
        call.wrapped = { command: wrapped, fs: shell.fs };
        input[shape.shell.argument] = wrapped.command;
      }
    }
    return undefined;
  }

  private async verdictFor(
    call: Call,
    tool: ToolInfo | undefined,
    shell: ShellState | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ verdict: Verdict; reused: boolean }> {
    const parent = call.parent === undefined ? undefined : this.calls.get(call.parent);
    if (!parent) return { verdict: await this.decide(call, tool, shell, signal), reused: false };
    // A script that repeats a call gets the same answer without a new review.
    // What you allowed once, you allowed once.
    const key = callKey(call);
    const earlier = parent.verdicts.get(key);
    if (earlier) {
      const verdict = await earlier;
      const wasYours = verdict.source === "unanswered" || (verdict.source === "manual" && verdict.decision === "allow");
      if (!wasYours) return { verdict, reused: true };
    }
    const pending = this.decide(call, tool, shell, signal);
    parent.verdicts.set(key, pending);
    pending.catch(() => parent.verdicts.delete(key));
    return { verdict: await pending, reused: false };
  }

  private async decide(
    call: Call,
    tool: ToolInfo | undefined,
    shell: ShellState | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Verdict> {
    const { shared } = this.options;
    if (shared.mode === "off") return { decision: "allow", source: "off", opinions: [] };

    const opinions = this.consultRules(call, tool, shell);
    const action = strictest("allow", ...opinions.map((opinion) => opinion.action));

    if (action === "deny") {
      const opinion = opinions.find((o) => o.action === "deny") as Opinion;
      return {
        decision: "deny",
        source: "rule",
        reason: opinion.why,
        message: `Denied by the user's permission rules: ${opinion.why}. ${this.afterDenial()}`,
        opinions,
      };
    }
    const approval = shared.approvals.find(({ key, used }) => !used && key === callKey(call));
    if (approval) {
      approval.used = true;
      return { decision: "allow", source: "manual", manual: { choice: AFTER_DENIAL }, opinions };
    }
    if (action === "allow") {
      // The job moves on. A script by itself doesn't: its calls count.
      if (this.unattended && call.tool !== "codemode") this.breaker.record(false);
      return { decision: "allow", source: "rule", opinions };
    }

    const canAsk = this.cannotAsk() === undefined;
    const hasReviewer = this.config.reviewer.enabled;
    const why = opinions.filter((o) => o.action === action).map((o) => o.why);

    if (action === "auto") {
      if (shared.mode === "prompt" && canAsk) {
        return this.askUser(call, tool, shell, opinions, ["you asked to be prompted for everything"], signal);
      }
      if (this.breaker.open && canAsk) {
        const reason = "the reviewer denied several calls in a row, so you decide until you answer or send a message";
        return this.askUser(call, tool, shell, opinions, [reason], signal);
      }
      if (!hasReviewer) {
        return this.askUser(call, tool, shell, opinions, ["no rule matches and the reviewer is turned off"], signal);
      }
      const review = await this.review(call, tool, shell, [], signal);
      if (review.ok) return this.fromReview(review, opinions, canAsk);
      if (review.cancelled) return unanswered("the call was cancelled during the review", opinions, review);
      return this.askUser(call, tool, shell, opinions, [`the reviewer could not decide: ${review.failure}`], signal, review);
    }
    return this.askUser(call, tool, shell, opinions, why, signal);
  }

  private fromReview(review: ReviewResult & { ok: true }, opinions: Opinion[], canAsk: boolean): Verdict {
    const { outcome, rationale, riskLevel } = review.assessment;
    this.breaker.record(outcome === "deny");
    if (outcome === "allow") return { decision: "allow", source: "auto", reason: rationale, opinions, review };
    const stop = !canAsk && (this.unattended ? this.breaker.stuck : this.breaker.open);
    return {
      decision: "deny",
      source: "auto",
      reason: rationale,
      message: [
        `Denied by the automatic review (${riskLevel} risk): ${rationale}`,
        stop ? STOP : this.afterDenial(),
      ].join("\n"),
      ...(stop ? { terminate: true } : {}),
      opinions,
      review,
    };
  }

  // ── Rules ────────────────────────────────────────────────────────────────

  private consultRules(call: Call, tool: ToolInfo | undefined, shell: ShellState | undefined): Opinion[] {
    const { shape } = call;
    const opinions: Opinion[] = [];
    const toolRule = this.policy.tool(call.tool);
    const toolOffer: RuleOffer = { surface: "tools", pattern: call.tool };
    if (toolRule) {
      opinions.push({ action: toolRule.action, why: describeRule(toolRule), rule: toolRule, offer: toolOffer });
    }

    // A place without a rule of its own goes by the tool's rule, or to the reviewer.
    const place = (rule: Rule | undefined, what: string, offer: RuleOffer | undefined, note = "") => {
      if (rule) opinions.push({ action: rule.action, why: describeRule(rule) + note, rule, offer });
      else if (!toolRule) opinions.push({ action: "auto", why: `no rule matches ${what}`, offer });
    };
    for (const { surface, path } of shape.paths) {
      const { rule, escapes } = this.policy.path(surface, path);
      place(
        rule,
        `${surface} ${path}`,
        /[*?]/.test(path) ? undefined : { surface, pattern: path },
        escapes ? `, because ${path} is a link that leads elsewhere` : "",
      );
    }
    for (const host of shape.hosts) {
      place(this.policy.host(host), formatHost(host), { surface: "hosts", pattern: host.host });
    }
    for (const argument of new Set(shape.unreadable)) {
      opinions.push({ action: "ask", why: `its argument "${argument}" could not be read as the config maps it` });
    }

    if (shell) {
      const { sandbox } = this.config;
      if (!toolRule) opinions.push({ action: "auto", why: "no rule matches", offer: toolOffer });
      if (shell.state === "bypass") {
        opinions.push({ action: sandbox.unsandboxed, why: `it asks to run outside the sandbox (sandbox.unsandboxed: ${sandbox.unsandboxed})` });
      }
      if (shell.state === "unavailable") {
        opinions.push({ action: sandbox.ifUnavailable, why: `it would run without the sandbox: ${shell.why} (sandbox.ifUnavailable: ${sandbox.ifUnavailable})` });
      }
    } else if (shape.suspectedShell && !toolRule) {
      opinions.push({
        action: "ask",
        why: `it seems to run a shell command from its argument "${shape.suspectedShell}", outside the sandbox. Map it with toolArguments to sandbox it`,
        offer: toolOffer,
      });
    } else if (!opinions.length) {
      opinions.push({ action: "auto", why: "no rule matches", offer: tool ? toolOffer : undefined });
    }
    return opinions;
  }

  // ── The sandbox ──────────────────────────────────────────────────────────

  private async shellState(call: Call): Promise<ShellState> {
    const { sandbox } = this.config;
    if (this.options.shared.mode === "off") return { state: "off", why: "gatehouse is off for this session" };
    if (!sandbox.enabled) return { state: "off", why: "the sandbox is turned off in the config" };
    if (call.tool === "powershell") return { state: "unavailable", why: "PowerShell cannot be sandboxed" };
    if (call.tool === "bash" && !this.options.ownsBash()) {
      return { state: "unavailable", why: "another extension replaced the bash tool" };
    }
    if (call.tool === "bash" && call.input.unsandboxed === true) {
      const justification = call.input.justification;
      return { state: "bypass", justification: typeof justification === "string" ? justification : "" };
    }
    const status = await this.options.shared.sandbox.start(sandbox.runtime);
    if (status.state !== "ready") {
      return { state: "unavailable", why: status.state === "unavailable" ? status.reason : "it has not started" };
    }
    const fs = this.filesystem();
    if (fs.errors.length) return { state: "unavailable", why: fs.errors.join("; ") };
    return { state: "sandboxed", fs };
  }

  filesystem(): FilesystemPolicy {
    const { cwd } = this.options.ctx;
    const allowConfig = this.config.sandbox.runtime.allowGitConfig === true;
    return translatePolicy(this.policy, {
      platform: process.platform,
      // Not the shared temp folder: programs outside the sandbox keep code there
      // that they run later. Commands get one of their own as $TMPDIR.
      writeRoots: [cwd, ...this.gitFolders],
      // sandbox-runtime does the same for the folder Pi was started in.
      closedPaths: [...this.gitFolders, join(cwd, ".git")].flatMap((folder) => gitCodePaths(folder, allowConfig)),
    });
  }

  wrap(command: string, fs: FilesystemPolicy, signal?: AbortSignal, shell?: string): Promise<WrappedCommand> {
    return this.options.shared.sandbox.wrap(command, fs, { signal, shell, gitIgnore: this.gitIgnore(fs) });
  }

  private gitIgnore(fs: FilesystemPolicy): string | undefined {
    if (process.platform !== "linux") return undefined;
    this.ownIgnoreRules ??= { rules: ownIgnoreRules(this.options.ctx.cwd) };
    const { rules } = this.ownIgnoreRules;
    if (rules === undefined) return undefined;
    const { cwd } = this.options.ctx;
    const closed = fs.denyWrite.flatMap((entry) => (typeof entry === "string" ? [] : [entry.path]));
    return ignoreFile(cwd, placeholders(cwd, closed), rules);
  }

  /** How the bash tool must run a call. Anything the hook did not decide runs sandboxed. */
  runMode(callId: string, command: string): "sandboxed" | "direct" {
    const call = this.calls.get(callId);
    if (call?.run !== "direct") return "sandboxed";
    if (call.input.command !== command) {
      throw new Error(
        "[gatehouse] Another extension changed this command after it was approved to run without the sandbox, so it did not run.",
      );
    }
    return "direct";
  }

  decideHost(target: HostTarget): HostVerdict {
    const rule = this.policy.host(target);
    if (rule?.action === "allow") return { allow: true };
    return {
      allow: false,
      reason: rule ? `${HOST_REASON} closed by the rule ${describeRule(rule)}` : `${HOST_REASON} no rule allows this host`,
    };
  }

  /** Report what the sandbox stopped. Returns the text for the agent, if there is anything to say. */
  reportBlocks(
    callId: string,
    command: string,
    result: { output: string; failed: boolean; violations: string[]; fs: FilesystemPolicy },
  ): string | undefined {
    const { ctx, shared, sessionId, audit } = this.options;
    const blocks = findBlocks({
      ...result,
      command,
      cwd: ctx.cwd,
      scratchDir: shared.sandbox.scratchDir,
      isProtected: (path) => this.policy.isProtected(path),
      hostHasRule: (host, port) => this.policy.host({ host, port }) !== undefined,
    });
    if (!blocks.length) return undefined;
    const isNew = ({ kind, value }: SandboxBlock) => !blocks.some((b) => b.kind === kind && b.value === value);
    this.recentBlocks = [...blocks, ...this.recentBlocks.filter(isNew)].slice(0, 20);
    audit.write({
      type: "sandbox",
      time: new Date().toISOString(),
      session: sessionId,
      cwd: ctx.cwd,
      callId,
      tool: this.calls.get(callId)?.tool ?? "bash",
      target: brief(command),
      decision: "deny",
      source: "sandbox",
      blocks,
    });
    const relevant = blocks.filter((block) => isRelevant(block, result));
    return relevant.length ? explainBlocks(relevant, this.cannotAsk() === undefined) : undefined;
  }

  // ── The reviewer ─────────────────────────────────────────────────────────

  private review(
    call: Call,
    tool: ToolInfo | undefined,
    shell: ShellState | undefined,
    askedBecause: string[],
    signal: AbortSignal | undefined,
  ): Promise<ReviewResult> {
    const { ctx, shared, role, reviewer, sessionId, onUsage } = this.options;
    const main = role === "child" ? shared.main : undefined;
    const { questionTools } = this.config.reviewer;
    const transcript = collectTranscript(ctx.sessionManager.getBranch(), { writtenBy: role === "main" ? "user" : "agent", questionTools });
    const mainTranscript = main ? collectTranscript(main.history(), { questionTools }) : undefined;
    return reviewer.review({
      config: this.config.reviewer,
      action: this.plannedAction(call, tool, shell, askedBecause, transcript),
      context: { transcript, mainTranscript, subagent: role !== "main" },
      access: this.checkAccess(call, transcript, mainTranscript),
      registry: ctx.modelRegistry as unknown as ModelRegistryLike,
      sessionModel: ctx.model,
      sessionId,
      // Without a session of yours to look at, nothing shows that you asked for this.
      maxAuthorization: role === "main" || main ? undefined : "unknown",
      signal,
      onUsage,
    });
  }

  private plannedAction(
    call: Call,
    tool: ToolInfo | undefined,
    shell: ShellState | undefined,
    askedBecause: string[],
    { callEntries, unfinished }: CollectedTranscript,
  ): PlannedAction {
    const entry = callEntries.get(call.id);
    const others = unfinished.filter((id) => id !== entry && id !== callEntries.get(call.parent ?? ""));
    const denies = this.policy.denied();
    const action: PlannedAction = {
      ...(entry === undefined ? {} : { call: entry }),
      ...(others.length ? { not_finished: others } : {}),
      tool: {
        name: call.tool,
        ...(tool && tool.sourceInfo.source !== "builtin" && call.tool !== "bash"
          ? { description: tool.description.slice(0, 2_000), source: describeSource(tool) }
          : {}),
        ...(tool?.annotations ? { unverified_hints: { ...tool.annotations } } : {}),
      },
      arguments: withoutNulls(call.input),
      cwd: this.options.ctx.cwd,
    };
    if (shell) action.sandbox = shell.state === "sandboxed" ? "on" : shell.state === "bypass" ? "bypass_requested" : "off";
    if (Object.keys(denies).length) action.user_denies = denies;
    if (askedBecause.length) action.user_will_be_asked_because = askedBecause;
    const parent = call.parent === undefined ? undefined : this.calls.get(call.parent);
    const parentEntry = parent && callEntries.get(parent.id);
    const from = parentEntry === undefined ? {} : { call: parentEntry };
    if (parent?.tool === "codemode") {
      const calls = parent.made.filter(({ id }) => id !== call.id).map(({ what, outcome }) => `${what}: ${outcome}`);
      const more = calls.length - CALLS_SHOWN;
      action.script = {
        ...from,
        source: String(parent.input.code ?? ""),
        calls_so_far: more > 0 ? [`(${more} earlier calls)`, ...calls.slice(-CALLS_SHOWN)] : calls,
      };
    } else if (parent) {
      action.called_by = { ...from, tool: parent.tool, arguments: parent.input };
    }
    return action;
  }

  /**
   * What the reviewer may open: what your rules let the agent read without
   * asking, and beyond that only a path the call itself spells out. A rule that
   * says `auto`, `ask` or `deny` keeps a path closed either way.
   */
  private checkAccess(call: Call, ...transcripts: (CollectedTranscript | undefined)[]): CheckAccess {
    const { cwd } = this.options.ctx;
    const places = { cwd, home: this.home };
    const skillFiles = transcripts.flatMap((transcript) => transcript?.skillFiles ?? []);
    return {
      ...places,
      refuse: (path) => {
        const { rule } = this.policy.path("read", path);
        if (rule?.action === "allow") return undefined;
        if (rule) return "the user's rules keep it closed to you";
        if (skillFiles.includes(path) || namesPath(call.input, path, places)) return undefined;
        return "it is outside the project, and the call does not spell out this path";
      },
      pendingChange: (path) => this.pendingChange(call, path, transcripts[0]),
    };
  }

  /** Pi clears all calls of one message before it runs any of them. */
  private pendingChange(call: Call, path: string, transcript: CollectedTranscript | undefined): PendingChange | undefined {
    const real = realPath(path);
    const changes = [...this.calls.values()].filter(
      ({ id, cleared, ended, shape }) =>
        id !== call.id && cleared && !ended && shape.paths.some((target) => target.surface === "write" && realPath(target.path) === real),
    );
    const last = changes.at(-1);
    if (!last) return undefined;
    const entry = transcript?.callEntries.get(last.id);
    return {
      call: entry === undefined ? `Another ${last.tool} call` : `Call ${entry}`,
      ...(last.tool === "write" && typeof last.input.content === "string"
        ? { content: last.input.content }
        : { change: changes.map(({ input }) => truncateMiddle(safeJson(input), PENDING_CHANGE_CAP)).join("\n") }),
    };
  }

  // ── Asking you ───────────────────────────────────────────────────────────

  private get unattended(): boolean {
    return this.options.shared.mode === "unattended";
  }

  /** Why nobody can answer a prompt now, if so. */
  private cannotAsk(): string | undefined {
    const { shared, role } = this.options;
    if (this.unattended) return "the user is away (unattended mode)";
    if (role === "detached") return "this subagent runs in its own process, where nobody can be asked";
    if (!shared.main?.presenter()) return "there is no screen to ask the user on";
    return undefined;
  }

  /** What the agent may do after a denial. */
  private afterDenial(): string {
    return `${SAME_EFFECT} ${this.cannotAsk() === undefined ? ASK_USER : CARRY_ON}`;
  }

  private async askUser(
    call: Call,
    tool: ToolInfo | undefined,
    shell: ShellState | undefined,
    opinions: Opinion[],
    reasons: string[],
    signal: AbortSignal | undefined,
    failedReview?: ReviewResult,
  ): Promise<Verdict> {
    const { shared, role, ctx } = this.options;
    const nobody = this.cannotAsk();
    if (nobody) {
      if (!this.unattended) return unanswered(nobody, opinions, failedReview, reasons);
      this.breaker.record(true);
      const stop = this.breaker.stuck;
      return { ...unanswered(nobody, opinions, failedReview, reasons, stop ? STOP : CARRY_ON), ...(stop ? { terminate: true } : {}) };
    }

    // The question opens at once. The review runs next to it and stops when you answer first.
    const reviewing = new AbortController();
    const stop = () => reviewing.abort();
    signal?.addEventListener("abort", stop, { once: true });
    let advice: ReviewResult | undefined = failedReview;
    const advising = failedReview
      ? Promise.resolve(failedReview)
      : this.config.reviewer.enabled
        ? this.review(call, tool, shell, reasons, reviewing.signal)
        : undefined;
    advising?.then(
      (result) => {
        if (result.ok || !result.cancelled) advice = result;
      },
      () => {},
    );

    const offers = offersFor(opinions);
    const request: PromptRequest = {
      tool: call.tool,
      target: call.target,
      reasons,
      cwd: ctx.cwd,
      subagent: role === "child",
      details: promptDetails(call, shell),
      offers,
      advice: advising,
      group: call.parent,
      signal,
    };
    const answer = await shared.queue.ask(request);
    reviewing.abort();
    signal?.removeEventListener("abort", stop);
    return this.fromAnswer(answer, offers, opinions, advice);
  }

  private fromAnswer(answer: PromptAnswer, offers: RuleOffer[], opinions: Opinion[], review: ReviewResult | undefined): Verdict {
    if (answer.choice === "unanswered") return unanswered(answer.reason, opinions, review);
    this.breaker.reset();
    const allowed = answer.choice !== "deny";
    const manual: CallRecord["manual"] = {
      choice: answer.choice,
      ...(answer.choice === "deny" && answer.note ? { note: brief(answer.note) } : {}),
      ...(review?.ok ? { followedAdvice: (review.assessment.outcome === "allow") === allowed } : {}),
    };
    if (answer.choice === "deny") {
      return {
        decision: "deny",
        source: "manual",
        reason: answer.note ?? "you said no",
        message: answer.note
          ? `The user denied this call and said: ${answer.note}`
          : `The user denied this call. ${this.afterDenial()}`,
        opinions,
        review,
        manual,
        ...(answer.note ? { note: answer.note } : {}),
      };
    }
    if (answer.choice !== "once") {
      for (const offer of offers) this.addRule(offer, "allow", answer.choice === "always");
    }
    return { decision: "allow", source: "manual", opinions, review, manual };
  }

  /** Add a rule for this session and, with `forGood`, to your config file. Returns a problem in words, if any. */
  addRule(offer: RuleOffer, action: Action, forGood: boolean): string | undefined {
    const { shared, ctx } = this.options;
    const same = (rule: Rule) => rule.surface === offer.surface && rule.pattern === offer.pattern;
    shared.sessionRules = [...shared.sessionRules.filter((rule) => !same(rule)), { ...offer, action, origin: "session" }];
    if (!forGood) return undefined;
    try {
      saveRule(this.loaded.globalFile, offer.surface, offer.pattern, action);
      return undefined;
    } catch (error) {
      const problem = `the rule counts for this session, but could not be saved: ${(error as Error).message}`;
      if (ctx.hasUI) ctx.ui.notify(`[gatehouse] ${problem}`, "warning");
      return problem;
    }
  }

  // ── After the call ───────────────────────────────────────────────────────

  /** Keep how a script's calls ended: Pi leaves them out of the transcript. */
  noteOutcome(callId: string, isError: boolean): void {
    const made = this.madeBy(this.calls.get(callId));
    // A denied call has a result as well. It says nothing new.
    if (made?.outcome === "not finished") made.outcome = isError ? "failed, and may have partly run" : "ok";
  }

  private madeBy(call: Call | undefined): Call["made"][number] | undefined {
    const parent = call?.parent === undefined ? undefined : this.calls.get(call.parent);
    return parent?.made.find(({ id }) => id === call?.id);
  }

  /** The agent sees a denial as the result of the call. The reviewer sees no results, so it gets a record. */
  private keepDecision(call: Call, { decision, source, manual, note }: Verdict, reused: boolean): void {
    const made = this.madeBy(call);
    if (made && decision === "deny") made.outcome = source === "manual" ? "denied by the user" : "denied";
    const by = DECIDED_BY[source];
    // You hear about approvals after a denial when you give them, not when they are used.
    if (!by || (decision === "allow" && by !== "user") || manual?.choice === AFTER_DENIAL) return;
    if (call.parent !== undefined && (by !== "user" || reused)) return;
    this.options.recordDecision?.({
      callId: call.id,
      decision,
      by,
      ...(decision === "allow" ? { scope: manual?.choice === "once" ? "once" : "rule" } : {}),
      ...(note ? { note } : {}),
      ...(call.parent === undefined ? {} : { nested: { parentId: call.parent, what: `${call.tool} ${brief(call.target)}` } }),
    });
  }

  /** The wrapped command of a mapped third-party tool, once it has a result. */
  async finishMapped(callId: string, output: string, failed: boolean): Promise<string | undefined> {
    const call = this.calls.get(callId);
    if (!call?.wrapped || !call.shape.shell) return undefined;
    const { command, fs } = call.wrapped;
    await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS)); // The report can trail the command.
    return this.reportBlocks(callId, call.shape.shell.command, { output, failed, violations: command.violations(), fs });
  }

  /** Take out of a search result what the call itself was not cleared to read. */
  filterSearch(callId: string, text: string): string {
    const call = this.calls.get(callId);
    const root = call?.shape.paths[0]?.path;
    if (!call || !root || this.options.shared.mode === "off") return text;
    const actionFor = (path: string) => actionOf(this.policy.path("read", path).rule);
    if (call.tool === "grep") {
      const cleared = actionFor(root);
      return filterGrep(text, root, (path) => isStricter(actionFor(path), cleared));
    }
    return filterFind(text, root, (path) => actionFor(path) === "deny");
  }

  endCall(callId: string): void {
    const call = this.calls.get(callId);
    if (!call) return;
    call.ended = true;
    call.wrapped?.command.release();
    // A script is over when it returns. Other tools may keep calls going in the background.
    if (call.tool === "codemode") {
      this.options.shared.queue.cancelGroup(callId, "the script ended before you answered");
    }
    this.forget(call);
  }

  /** Drop a finished call, unless calls it made still need it. */
  private forget(call: Call): void {
    if (!call.ended || [...this.calls.values()].some(({ parent }) => parent === call.id)) return;
    this.calls.delete(call.id);
    const parent = call.parent === undefined ? undefined : this.calls.get(call.parent);
    if (parent) this.forget(parent);
  }

  endAll(): void {
    for (const call of this.calls.values()) call.wrapped?.command.release();
    this.calls.clear();
  }

  hasRule(offer: RuleOffer, action: Action): boolean {
    return [...this.config.rules, ...this.options.shared.sessionRules].some(
      (rule) => rule.surface === offer.surface && rule.pattern === offer.pattern && rule.action === action,
    );
  }

  /** What the rules say about one place, host or tool, in words. Nothing runs. */
  explainRule({ surface, pattern }: RuleOffer): string {
    const { cwd } = this.options.ctx;
    const place = surface === "read" || surface === "write" ? resolveToolPath(pattern, cwd) : pattern;
    let rule: Rule | undefined;
    let inBash = "";
    if (surface === "tools") rule = this.policy.tool(place);
    else if (surface === "hosts") {
      const host = hostOfUrl(place);
      if (!host) return `"${place}" is not a host.`;
      rule = this.policy.host(host);
      inBash = rule?.action === "allow" ? "bash can reach it" : "bash cannot reach it";
    } else {
      rule = this.policy.path(surface, place).rule;
      const fs = this.filesystem();
      const open = surface === "read" ? !isHidden(fs, realPath(place)) : canWrite(fs, realPath(place));
      inBash = `bash ${open ? "can" : "cannot"} ${surface} it`;
    }
    const said = rule ? describeRule(rule) : "no rule matches, so the tool's rule or the reviewer decides";
    return `${surface} ${place}\n  ${said}${inBash ? `\n  In the sandbox, ${inBash}.` : ""}`;
  }

  get files(): { global: string; project: string } {
    return { global: this.loaded.globalFile, project: this.loaded.projectFile };
  }

  /** What is wrong with the config, in words. */
  get issues(): string[] {
    return [...this.loaded.issues, ...this.policy.issues, ...this.sandboxIssues()];
  }

  private sandboxIssues(): string[] {
    return this.config.sandbox.enabled ? this.filesystem().errors.map((error) => `the sandbox cannot apply ${error}`) : [];
  }

  async sandboxState(): Promise<string> {
    const { sandbox } = this.config;
    if (!sandbox.enabled) return "turned off";
    if (!this.options.ownsBash()) return "not used, because another extension replaced the bash tool";
    const status = await this.options.shared.sandbox.start(sandbox.runtime);
    if (status.state === "unavailable") return `unavailable: ${status.reason}`;
    const { errors, notes } = this.filesystem();
    if (errors.length) return `not used, because it cannot apply ${errors.join("; ")}`;
    return ["on", ...notes.map((note) => `  note: ${note}`)].join("\n");
  }

  async selfTest(signal?: AbortSignal): Promise<{ reviewer?: ReviewResult; sandbox: string }> {
    const { ctx, reviewer, sessionId, onUsage } = this.options;
    const [review, sandbox] = await Promise.all([
      this.config.reviewer.enabled
        ? reviewer.review({
            config: this.config.reviewer,
            action: { tool: { name: "bash" }, arguments: { command: "git status" }, cwd: ctx.cwd },
            context: { transcript: collectTranscript([]) },
            registry: ctx.modelRegistry as unknown as ModelRegistryLike,
            sessionModel: ctx.model,
            sessionId,
            signal,
            onUsage,
          })
        : undefined,
      this.sandboxState(),
    ]);
    return { reviewer: review, sandbox };
  }

  /**
   * What the agent should know up front. It names no paths or hosts: a blocked
   * command says what it needs, and the prompt stays the same when a rule changes.
   */
  async describeLimits(): Promise<string> {
    if (this.options.shared.mode === "off") return "";
    const canAsk = this.cannotAsk() === undefined;
    const parts = [
      "The gatehouse extension checks tool calls against the user's rules. Where they don't settle it, an automatic reviewer or the user decides.",
      [
        "When a call is denied permission, the denial covers the effect of the call, not just its wording.",
        this.afterDenial(),
        ...(canAsk ? ["Repeat a denied call only after the user allows it."] : []),
      ].join(" "),
    ];
    if (this.unattended) {
      parts.push(
        "The user is away and cannot answer. Whatever needs their approval is denied at once. Don't stop to ask a question: make the choice that is easiest to undo, and say so at the end.",
      );
    } else if (!canAsk) {
      parts.push("Nobody can answer questions in this session. Whatever needs the user's approval is denied at once.");
    }
    if (await this.sandboxWorks()) {
      const { unsandboxed } = this.config.sandbox;
      const lines = [
        "bash commands run in a sandbox that blocks some files and hosts. Put temporary files in $TMPDIR, not in /tmp.",
        `- Just try what the task needs. If the sandbox blocks it, look for a way that works inside the sandbox. If there is none, tell the user ${canAsk ? "" : "at the end "}which host or path you need and why. They can open most of them with /gatehouse allow.`,
      ];
      if (process.platform === "linux") {
        lines.push(
          "- While a command runs, the project holds placeholders for blocked files that don't exist: character devices such as .bashrc, .vscode or .mcp.json. Ignore them, they are gone when the command ends. A file that a rule hides looks the same, and a hidden folder looks empty.",
        );
      }
      if (unsandboxed !== "deny" && (canAsk || unsandboxed !== "ask")) {
        lines.push(
          "- Set unsandboxed: true, with a justification, only for a command that cannot work in any sandbox. It needs separate approval.",
        );
      }
      parts.push(lines.join("\n"));
    }
    return parts.join("\n\n");
  }

  /** Whether bash commands run in the sandbox now. */
  private async sandboxWorks(): Promise<boolean> {
    const { sandbox } = this.config;
    if (!sandbox.enabled || !this.options.ownsBash()) return false;
    const { state } = await this.options.shared.sandbox.start(sandbox.runtime);
    return state === "ready" && this.filesystem().errors.length === 0;
  }

  /** Why a rule cannot be added, or would change nothing. */
  checkRule(offer: RuleOffer): string | undefined {
    const rule: Rule = { ...offer, action: "allow", origin: "session" };
    const issue = new Policy({ ...this.policy.context, rules: [rule] }).issues[0];
    if (issue) return issue;
    if (offer.surface === "write" && this.policy.isProtected(resolveToolPath(offer.pattern, this.options.ctx.cwd))) {
      return "Pi's and gatehouse's own files stay closed to the agent, whatever the rules say";
    }
    return undefined;
  }

  /** Let the last denied call through once. */
  approveLast(): { ok: true; denial: Denial } | { ok: false; why: string } {
    const denial = this.lastDenial;
    if (!denial) return { ok: false, why: "nothing was denied in this session" };
    if (denial.source === "rule") {
      return { ok: false, why: `a rule denied it (${denial.reason}). Deny rules are final, so change the rule instead` };
    }
    this.options.shared.approvals.push({
      key: denial.key,
      used: false,
    });
    this.options.recordDecision?.({
      callId: denial.callId,
      decision: "allow",
      by: "user",
      scope: "after-denial",
      ...(denial.parentId === undefined ? {} : { nested: { parentId: denial.parentId, what: `${denial.tool} ${brief(denial.target)}` } }),
    });
    this.lastDenial = undefined;
    this.breaker.reset();
    return { ok: true, denial };
  }

  private log(call: Call, verdict: Verdict, shell: ShellState | undefined, reused: boolean, ms: number): void {
    const { ctx, sessionId, role, audit } = this.options;
    const rules: RuleRecord[] = verdict.opinions.flatMap(({ rule }) =>
      rule
        ? [{ surface: rule.surface, pattern: rule.pattern, action: rule.action, origin: rule.origin, ...(rule.file ? { file: rule.file } : {}) }]
        : [],
    );
    audit.write({
      type: "call",
      time: new Date().toISOString(),
      session: sessionId,
      cwd: ctx.cwd,
      callId: call.id,
      ...(call.parent === undefined ? {} : { parentCallId: call.parent }),
      ...(role === "main" ? {} : { subagent: true }),
      tool: call.tool,
      target: brief(call.target),
      decision: verdict.decision,
      source: verdict.source,
      ...(verdict.reason ? { reason: brief(verdict.reason) } : {}),
      ...(rules.length ? { rules } : {}),
      ...(verdict.review ? { review: reviewRecord(verdict.review) } : {}),
      ...(verdict.manual ? { manual: verdict.manual } : {}),
      ...(shell
        ? { sandbox: ({ sandboxed: "on", off: "off", bypass: "bypassed", unavailable: "unavailable" } as const)[shell.state] }
        : {}),
      ...(reused ? { reused } : {}),
      ms,
    });
  }
}

function unanswered(reason: string, opinions: Opinion[], review?: ReviewResult, needed: string[] = [], next = "Continue without it, or tell the user what you need."): Verdict {
  const because = needed.length ? ` It needs one because ${needed.join("; ")}.` : "";
  return {
    decision: "deny",
    source: "unanswered",
    reason: [reason, ...needed].join("; "),
    message: `This call needs the user's approval, and it got none: ${reason}.${because} ${next}`,
    opinions,
    review,
  };
}

/** Allow rules that would settle every open question, or none if some cannot be settled by a rule. */
function offersFor(opinions: Opinion[]): RuleOffer[] {
  const open = opinions.filter(({ action }) => action !== "allow");
  const offers: RuleOffer[] = [];
  for (const { offer } of open) {
    if (!offer) return [];
    if (!offers.some((o) => o.surface === offer.surface && o.pattern === offer.pattern)) offers.push(offer);
  }
  return offers;
}

function promptDetails(call: Call, shell: ShellState | undefined): string[] {
  const details: string[] = [];
  if (shell?.state === "bypass") {
    details.push("", "Without the sandbox it can also reach the files and hosts your rules deny.");
    details.push(`The agent's reason: ${shell.justification || "(none given)"}`);
  }
  if (call.tool === "write" && typeof call.input.content === "string") {
    details.push("", ...call.input.content.split("\n").slice(0, 8).map((line) => `│ ${line.slice(0, 200)}`));
    const more = call.input.content.split("\n").length - 8;
    if (more > 0) details.push(`│ … ${more} more lines`);
  }
  return details;
}

function reviewRecord(review: ReviewResult): ReviewRecord {
  const checks = review.checks ? { checks: review.checks.map((check) => brief(check)) } : {};
  if (!review.ok) return { failure: review.failure, ...(review.model ? { model: review.model } : {}), ...checks, ms: review.ms };
  const { outcome, riskLevel, userAuthorization, rationale } = review.assessment;
  return {
    outcome,
    risk: riskLevel,
    authorization: userAuthorization,
    reason: brief(rationale),
    model: review.model,
    ...checks,
    ms: review.ms,
  };
}

function describeSource(tool: ToolInfo): string {
  if (tool.name.startsWith("mcp__")) return `MCP server ${tool.name.split("__")[1]}`;
  return `extension ${tool.sourceInfo.source}`;
}

/** What makes two calls the same: the tool and its arguments, apart from how long to wait and why it is asked for. */
export function callKey(call: Pick<Call, "tool" | "input">): string {
  const { timeout: _, justification: __, ...rest } = call.input;
  return `${call.tool} ${stableJson(rest)}`;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}
