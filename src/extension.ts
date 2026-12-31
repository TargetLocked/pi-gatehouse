/** Wires the gate into Pi's events. Everything else lives in modules that don't know Pi's event API. */

import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

import { createPresenter } from "./approval/dialog";
import { AuditLog } from "./audit/log";
import { Background } from "./background";
import { type BashCall, createGatedBash, isGatedBash } from "./bash";
import { registerCommands } from "./commands";
import { auditFile, loadConfig } from "./config";
import { Gate } from "./gate";
import { loadBundledPrompts } from "./reviewer/prompt";
import { type CompleteFn, Reviewer } from "./reviewer/review";
import { DECISION_ENTRY } from "./reviewer/transcript";
import { type SharedState, sharedState } from "./shared";
import type { Mode } from "./types";

export interface ExtensionOptions {
  complete: CompleteFn;
  agentDir?: string;
}

const STATUS_KEY = "gatehouse";
const MODE_STATUS: Record<Mode, string | undefined> = {
  normal: undefined,
  prompt: "gatehouse asks for everything",
  unattended: "gatehouse unattended",
  off: "gatehouse off",
};

export function createGatehouse(pi: ExtensionAPI, options: ExtensionOptions): void {
  const agentDir = options.agentDir ?? getAgentDir();
  let gate: Gate | undefined;
  let shared: SharedState | undefined;
  let sessionId = "";
  const background = new Background<BashCall>();

  const audit = new AuditLog(
    auditFile(agentDir),
    () => gate?.config.audit.enabled ?? true,
    (message) => console.error(`[gatehouse] ${message}`),
  );

  /**
   * Usually called when the session starts. A subagent extension can create a
   * session without that event, and its first call must not slip through.
   */
  function open(ctx: ExtensionContext): Gate {
    if (gate) return gate;
    shared = sharedState();
    sessionId = ctx.sessionManager.getSessionId();
    const role = shared.roleOf(ctx.mode);
    const created = new Gate({
      ctx,
      sessionId,
      role,
      loaded: loadConfig(agentDir, ctx.cwd),
      agentDir,
      shared,
      reviewer: new Reviewer(options.complete, loadBundledPrompts()),
      audit,
      tools: () => pi.getAllTools(),
      ownsBash: () => isGatedBash(pi.getAllTools().find(({ name }) => name === "bash")),
      recordDecision: (decision) => pi.appendEntry(DECISION_ENTRY, decision),
      onUsage: ({ provider, model, usage }) => pi.appendUsage({ kind: "gatehouse", provider, model, usage, note: "review" }),
    });
    gate = created;
    const present = role === "main" ? createPresenter(ctx) : undefined;
    shared.sessions.set(sessionId, {
      id: sessionId,
      role,
      presenter: () => present,
      history: () => ctx.sessionManager.getBranch(),
      decideHost: (target) => created.decideHost(target),
    });
    return created;
  }

  function showStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI || !shared) return;
    const { mode, sandbox } = shared;
    const parts = [
      MODE_STATUS[mode],
      sandbox.status.state === "unavailable" && gate?.config.sandbox.enabled ? "no sandbox" : undefined,
    ].filter(Boolean);
    ctx.ui.setStatus(STATUS_KEY, parts.length ? ctx.ui.theme.fg("warning", parts.join(", ")) : undefined);
  }

  // Before any session starts: extensions that wrap bash look for it then, and
  // the first extension to register a name keeps it.
  if (loadConfig(agentDir, process.cwd()).config.sandbox.enabled) {
    pi.registerTool(
      createGatedBash({
        gate: open,
        background,
        shell: () => {
          const { shellPath, shellCommandPrefix } = pi.getSettings();
          return { shellPath, commandPrefix: shellCommandPrefix };
        },
      }),
    );
  }

  pi.on("session_start", (_event, ctx) => {
    const opened = open(ctx);
    if (opened.role !== "main") return;
    if (opened.issues.length) {
      ctx.ui.notify(`[gatehouse] Check your config:\n${opened.issues.join("\n")}`, "warning");
    }
    if (!opened.config.sandbox.enabled) return;
    if (!isGatedBash(pi.getAllTools().find(({ name }) => name === "bash"))) {
      ctx.ui.notify(
        "[gatehouse] Another extension replaced the bash tool, so its commands cannot be sandboxed. Each one follows sandbox.ifUnavailable. Turn one of the two extensions off.",
        "warning",
      );
      return;
    }
    // Don't hold up the start. The first command waits for it.
    void shared?.sandbox.start(opened.config.sandbox.runtime).then((status) => {
      if (status.state !== "unavailable") return;
      const { ifUnavailable } = opened.config.sandbox;
      ctx.ui.notify(
        `[gatehouse] The sandbox is unavailable: ${status.reason}.\nbash commands follow sandbox.ifUnavailable: ${ifUnavailable}.`,
        "warning",
      );
      showStatus(ctx);
    });
  });

  pi.on("session_shutdown", async (event) => {
    if (!gate || !shared) return;
    const { role } = gate;
    gate.endAll();
    shared.sessions.delete(sessionId);
    gate = undefined;
    if (role !== "child") await shared.close(event.reason);
    shared = undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    event.systemPromptOptions.sections.gatehouse = open(ctx).describeLimits();
    return undefined;
  });

  pi.on("input", (event, ctx) => {
    const opened = open(ctx);
    if (opened.role === "main" && event.source !== "extension") opened.breaker.reset();
    return undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    const claim = background.claim(event.toolName, event.toolCallId);
    if (claim === "late") return { block: true, reason: "The command is still running in the call that started it." };
    return claim === "taken" ? undefined : open(ctx).onToolCall(event, ctx.signal);
  });

  pi.on("tool_result", async (event, ctx) => {
    const opened = open(ctx);
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    let changed: string | undefined;
    if ((event.toolName === "grep" || event.toolName === "find") && !event.isError) {
      const filtered = opened.filterSearch(event.toolCallId, text);
      if (filtered !== text) changed = filtered;
    }
    const note = await opened.finishMapped(event.toolCallId, text, event.isError);
    opened.noteOutcome(event.toolCallId, event.isError);
    if (changed !== undefined) return { content: [{ type: "text", text: changed }] };
    if (note) {
      return {
        content: [...event.content, { type: "text", text: note }],
        ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
      };
    }
    return undefined;
  });

  pi.on("tool_execution_end", (event) => {
    background.ended(event.toolCallId);
    gate?.endCall(event.toolCallId);
  });

  registerCommands(pi, {
    gate: open,
    shared: () => shared ?? sharedState(),
    recentBlocks: () => gate?.recentBlocks ?? [],
    audit: () => audit,
    reload: (ctx) => open(ctx).useConfig(loadConfig(agentDir, ctx.cwd)),
    showStatus,
  });
}
