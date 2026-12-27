/** `/gatehouse` and `/audit`. */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import type { RuleOffer } from "./approval/queue";
import { oneLine } from "./approval/text";
import type { AuditLog, SandboxBlock } from "./audit/log";
import { denialReport, suggestChanges } from "./audit/report";
import type { Gate } from "./gate";
import { withoutPort } from "./sandbox/blocks";
import type { SharedState } from "./shared";
import type { Mode, Surface } from "./types";

export interface CommandOptions {
  gate(ctx: ExtensionCommandContext): Gate;
  shared(): SharedState;
  recentBlocks(): readonly SandboxBlock[];
  audit(): AuditLog;
  /** Read the config files again after a change. */
  reload(ctx: ExtensionCommandContext): void;
  showStatus(ctx: ExtensionCommandContext): void;
}

const KINDS: Record<string, Surface> = { host: "hosts", read: "read", write: "write", tool: "tools" };
const MODES: Record<Mode, string> = {
  normal: "Rules first, the reviewer decides the rest.",
  prompt: "Everything the reviewer would decide alone comes to you, with its advice.",
  unattended: "Rules and the reviewer decide as usual. What would ask you is denied at once.",
  off: "No rules, no reviewer and no sandbox until you switch back or the session ends.",
};
const SUBCOMMANDS: Record<string, string> = {
  status: "what is active, and what the sandbox blocked lately",
  allow: "allow host|read|write|tool <name or path> [always]",
  check: "check host|read|write|tool <name or path>: which rule applies",
  approve: "let the last denied call through once",
  "mode normal": MODES.normal,
  "mode prompt": MODES.prompt,
  "mode unattended": MODES.unattended,
  "mode off": MODES.off,
  test: "try the reviewer and the sandbox",
};

export function registerCommands(pi: ExtensionAPI, options: CommandOptions): void {
  pi.registerCommand("gatehouse", {
    description: "Permissions: status, allow, check, approve, mode, test",
    getArgumentCompletions: (prefix) => {
      const typed = prefix.trimStart();
      const blocked = typed.startsWith("allow ") ? [...offersOf(options.recentBlocks()).keys()] : [];
      const items = [
        ...Object.entries(SUBCOMMANDS),
        ...blocked.map((what): [string, string] => [`allow ${what}`, "blocked by the sandbox lately"]),
      ]
        // Offering what is already typed would only cost another Enter.
        .filter(([name]) => name.startsWith(typed) && name !== typed)
        .map(([name, description]) => ({ value: name, label: name, description }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const [command = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      switch (command) {
        case "status":
          return ctx.ui.notify(await statusText(ctx, options), "info");
        case "allow":
          return allow(rest, ctx);
        case "check": {
          const surface = KINDS[rest[0] ?? ""];
          const pattern = rest.slice(1).join(" ");
          if (!surface || !pattern) return ctx.ui.notify(usage(), "warning");
          return ctx.ui.notify(options.gate(ctx).explainRule({ surface, pattern }), "info");
        }
        case "approve":
          return approve(ctx);
        case "mode":
          return setMode(rest[0], ctx);
        case "test":
          return test(ctx);
        default:
          return ctx.ui.notify(usage(), "warning");
      }
    },
  });

  async function allow(words: string[], ctx: ExtensionCommandContext): Promise<void> {
    const gate = options.gate(ctx);
    let offer: RuleOffer | undefined;
    let always = words.length > 2 && words.at(-1) === "always";
    if (words.length === 0) {
      const picked = await pickBlock(ctx, gate.recentBlocks);
      if (!picked) return;
      offer = picked.offer;
      always = picked.always;
    } else {
      const surface = KINDS[words[0] as string];
      const pattern = words.slice(1, always ? -1 : undefined).join(" ");
      if (!surface || !pattern) return ctx.ui.notify(usage(), "warning");
      offer = { surface, pattern };
    }
    const problem = gate.checkRule(offer);
    if (problem) return ctx.ui.notify(`Not added: ${problem}.`, "warning");
    const failure = gate.addRule(offer, "allow", always);
    if (always && !failure) options.reload(ctx);
    const what = `${offer.surface} "${offer.pattern}"`;
    ctx.ui.notify(
      `Allowed ${what} ${always && !failure ? "for good" : "for this session"}. Tell the agent to try again.`,
      "info",
    );
    // The agent sees this with your next message.
    pi.sendMessage(
      { customType: "gatehouse", content: `The user now allows ${what}. Calls that were blocked only by this can be tried again.`, display: false },
      { deliverAs: "nextTurn" },
    );
  }

  function approve(ctx: ExtensionCommandContext): void {
    const result = options.gate(ctx).approveLast();
    if (!result.ok) return ctx.ui.notify(`Nothing to approve: ${result.why}.`, "warning");
    const { tool, target } = result.denial;
    ctx.ui.notify(`Approved once: ${tool}: ${oneLine(target, 200)}`, "info");
    pi.sendMessage(
      {
        customType: "gatehouse",
        content: `The user approved this denied call once. Make exactly the same call again if it is still needed.\n${tool}: ${target}`,
        display: true,
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }

  async function setMode(name: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
    const shared = options.shared();
    let mode = name as Mode | undefined;
    if (!mode) {
      const labels = (Object.keys(MODES) as Mode[]).map((m) => `${m}: ${MODES[m]}`);
      const picked = await ctx.ui.select(`Mode (now ${shared.mode})`, labels);
      mode = picked?.split(":")[0] as Mode | undefined;
      if (!mode) return;
    }
    if (!(mode in MODES)) return ctx.ui.notify(usage(), "warning");
    const back = shared.mode === "unattended" && mode !== "unattended";
    if (mode !== shared.mode) options.gate(ctx).breaker.reset();
    shared.mode = mode;
    options.showStatus(ctx);
    ctx.ui.notify(`Mode ${mode}. ${MODES[mode]}${back ? " /audit shows what was denied meanwhile." : ""}`, mode === "off" ? "warning" : "info");
  }

  async function test(ctx: ExtensionCommandContext): Promise<void> {
    const gate = options.gate(ctx);
    ctx.ui.notify("Trying the reviewer and the sandbox…", "info");
    const { reviewer, sandbox } = await gate.selfTest(ctx.signal);
    const lines = [
      reviewer === undefined
        ? "Reviewer: turned off"
        : reviewer.ok
          ? `Reviewer: ${reviewer.model} answered in ${(reviewer.ms / 1000).toFixed(1)} s (${reviewer.assessment.outcome} for \`git status\`)`
          : `Reviewer: failed: ${reviewer.failure}`,
      `Sandbox: ${sandbox}`,
    ];
    ctx.ui.notify(lines.join("\n"), reviewer && !reviewer.ok ? "warning" : "info");
  }

  pi.registerCommand("audit", {
    description: "What was denied in this project, by whom, and which config changes would help",
    getArgumentCompletions: (prefix) =>
      prefix.trim() !== "all" && "all".startsWith(prefix.trim()) ? [{ value: "all", label: "all", description: "every project" }] : null,
    handler: async (args, ctx) => {
      const everywhere = args.trim() === "all";
      const log = options.audit();
      const records = log.read().filter(({ cwd }) => everywhere || cwd === ctx.cwd);
      if (!records.length) {
        return ctx.ui.notify(`Nothing in the audit log${everywhere ? "" : " for this project"} yet.\n${log.file}`, "info");
      }
      ctx.ui.notify(`${denialReport(records)}\n\nLog: ${log.file}`, "info");
      if (!ctx.hasUI) return;

      const gate = options.gate(ctx);
      const open = () =>
        suggestChanges(records).filter(({ offer, action }) => !gate.checkRule(offer) && !gate.hasRule(offer, action));
      for (let suggestions = open(); suggestions.length; suggestions = open()) {
        const labels = suggestions
          .slice(0, 12)
          .map(({ offer, action, why }) => `${offer.surface} "${offer.pattern}": ${action} (${why})`);
        const picked = await ctx.ui.select("Add a rule to your config?", [...labels, "Done"]);
        const suggestion = suggestions[labels.indexOf(picked ?? "")];
        if (!suggestion) return;
        const failure = gate.addRule(suggestion.offer, suggestion.action, true);
        if (failure) return;
        options.reload(ctx);
        ctx.ui.notify(`Added ${picked}`, "info");
      }
    },
  });
}

/** The rules that would open what was blocked, by how you would type them. */
function offersOf(blocks: readonly SandboxBlock[]): Map<string, RuleOffer> {
  const offers = new Map<string, RuleOffer>();
  for (const { kind, value, fixed } of blocks) {
    if (fixed) continue;
    const pattern = kind === "host" ? withoutPort(value) : value;
    offers.set(`${kind} ${pattern}`, { surface: KINDS[kind] as Surface, pattern });
  }
  return offers;
}

async function pickBlock(
  ctx: ExtensionCommandContext,
  blocks: readonly SandboxBlock[],
): Promise<{ offer: RuleOffer; always: boolean } | undefined> {
  const offers = offersOf(blocks);
  if (!offers.size) {
    ctx.ui.notify(`The sandbox blocked nothing lately.\n${usage()}`, "info");
    return undefined;
  }
  const label = await ctx.ui.select("Allow what?", [...offers.keys()]);
  const offer = offers.get(label ?? "");
  if (!offer) return undefined;
  const duration = await ctx.ui.select(`Allow ${label}`, ["For this session", "Always"]);
  return duration ? { offer, always: duration === "Always" } : undefined;
}

async function statusText(ctx: ExtensionCommandContext, options: CommandOptions): Promise<string> {
  const gate = options.gate(ctx);
  const shared = options.shared();
  const { reviewer } = gate.config;
  const model = reviewer.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}, the session's model` : "no model");
  const lines = [
    `Mode: ${shared.mode}. ${MODES[shared.mode]}`,
    `Reviewer: ${reviewer.enabled ? model : "turned off"}`,
    `Sandbox: ${await gate.sandboxState()}`,
    `Your config: ${gate.files.global}`,
    `Project rules: ${gate.files.project}`,
    `Audit log: ${gate.config.audit.enabled ? options.audit().file : "turned off"}`,
  ];
  if (gate.breaker.open && shared.mode !== "unattended") lines.push("The reviewer denied several calls in a row, so it asks you until you answer or send a message.");
  if (shared.sessionRules.length) {
    lines.push("Rules for this session:", ...shared.sessionRules.map((r) => `  ${r.surface} "${r.pattern}": ${r.action}`));
  }
  if (gate.recentBlocks.length) {
    lines.push(
      "Blocked by the sandbox lately (/gatehouse allow):",
      ...gate.recentBlocks.slice(0, 5).map(({ kind, value }) => `  ${kind} ${value}`),
    );
  }
  if (gate.issues.length) lines.push("Problems:", ...gate.issues.map((issue) => `  ${issue}`));
  return lines.join("\n");
}

function usage(): string {
  return ["Usage:", ...Object.entries(SUBCOMMANDS).map(([name, text]) => `  /gatehouse ${name}: ${text}`)].join("\n");
}
