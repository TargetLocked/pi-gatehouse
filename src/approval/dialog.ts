/** The approval dialog: Pi's terminal UI, and plain selects for RPC clients. */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, type KeybindingsManager, truncateToWidth, type TUI, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import type { ReviewResult } from "../reviewer/review";
import type { PendingPrompt, Presenter, PromptAnswer, PromptView, RuleOffer } from "./queue";
import { oneLine, visible } from "./text";

const COLLAPSED_LINES = 10;
const GROUP_LINES = 8;

type Result = { answer: PromptAnswer; all?: readonly PendingPrompt[] };

interface Option {
  label: string;
  result: () => Result | "note";
}

export function createPresenter(ctx: ExtensionContext): Presenter | undefined {
  if (!ctx.hasUI) return undefined;
  return ctx.mode === "tui" ? (view) => presentInTerminal(ctx, view) : (view) => presentAsSelect(ctx, view);
}

function optionsFor(pending: readonly PendingPrompt[]): Option[] {
  const first = pending[0];
  if (!first) return [];
  const { offers } = first.request;
  const only = pending.length > 1 ? " (the first call only)" : "";
  const options: Option[] = [{ label: `Allow once${only}`, result: () => ({ answer: { choice: "once" } }) }];
  if (offers.length) {
    const rules = describeOffers(offers);
    options.push(
      { label: `Allow for this session: ${rules}`, result: () => ({ answer: { choice: "session" } }) },
      { label: `Always allow: ${rules}`, result: () => ({ answer: { choice: "always" } }) },
    );
  }
  options.push(
    { label: `Deny${only}`, result: () => ({ answer: { choice: "deny" } }) },
    { label: "Deny and tell the agent why", result: () => "note" },
  );
  if (pending.length > 1) {
    const all = [...pending];
    options.push(
      { label: `Allow all ${all.length} waiting calls once`, result: () => ({ answer: { choice: "once" }, all }) },
      { label: `Deny all ${all.length} waiting calls`, result: () => ({ answer: { choice: "deny" }, all }) },
    );
  }
  return options;
}

export function describeOffers(offers: readonly RuleOffer[]): string {
  return offers
    .map(({ surface, pattern }) => (surface === "tools" ? `every ${pattern} call` : `${surfaceVerb(surface)} ${pattern}`))
    .map((text) => oneLine(text, 80))
    .join(", ");
}

function surfaceVerb(surface: string): string {
  return surface === "hosts" ? "the host" : surface === "read" ? "reading" : "writing";
}

export function describeAdvice(advice: ReviewResult | undefined): { text: string; tone: "muted" | "success" | "warning" | "error" } {
  if (!advice) return { text: "Reviewer: still thinking…", tone: "muted" };
  if (!advice.ok) return { text: `Reviewer: no advice (${oneLine(advice.failure, 120)})`, tone: "warning" };
  const { outcome, riskLevel, rationale } = advice.assessment;
  return {
    text: `Reviewer suggests: ${outcome} · ${riskLevel} risk · ${oneLine(rationale, 400)}`,
    tone: outcome === "allow" ? "success" : "error",
  };
}

function presentInTerminal(ctx: ExtensionContext, view: PromptView): Promise<Result> {
  const first = view.pending()[0];
  return ctx.ui.custom<Result>(
    (tui, theme, keybindings, done) => new ApprovalDialog(tui, theme, keybindings, view, done),
    { blocked: { kind: "permission", message: `Allow ${first?.request.tool ?? "a call"}?` } },
  );
}

export class ApprovalDialog {
  private options: Option[];
  private shape: string;
  /** Nothing is selected at first, so a stray Enter answers nothing. */
  private selected = -1;
  private expanded = false;
  private note: Input | undefined;
  private finished = false;
  private focusedValue = false;

  constructor(
    private readonly tui: Pick<TUI, "requestRender">,
    private readonly theme: Pick<Theme, "fg" | "bold">,
    private readonly keybindings: Pick<KeybindingsManager, "matches">,
    private readonly view: PromptView,
    private readonly done: (result: Result) => void,
  ) {
    this.options = optionsFor(view.pending());
    this.shape = this.shapeOf();
    view.onChange(() => this.refresh());
    if (view.signal.aborted) queueMicrotask(() => this.vanish());
    else view.signal.addEventListener("abort", () => this.vanish(), { once: true });
  }

  get focused(): boolean {
    return this.focusedValue;
  }
  set focused(value: boolean) {
    this.focusedValue = value;
    if (this.note) this.note.focused = value;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { theme } = this;
    const pending = this.view.pending();
    const first = pending[0];
    if (!first) return [];
    const { request } = first;
    const lines: string[] = [];
    const add = (text: string, indent = "") => {
      for (const line of wrapTextWithAnsi(text, Math.max(10, width - indent.length))) lines.push(indent + line);
    };

    lines.push(theme.fg("warning", "─".repeat(width)));
    const who = request.subagent ? "A subagent wants to use" : "The agent wants to use";
    add(theme.bold(`${who} ${visible(request.tool)}`));
    for (const reason of request.reasons) add(theme.fg("muted", `Asking because: ${visible(reason)}`));

    const wrapped = wrapTextWithAnsi(visible(request.target), Math.max(10, width - 2));
    const shown = this.expanded ? wrapped : wrapped.slice(0, COLLAPSED_LINES);
    lines.push("", ...shown.map((line) => `  ${line}`));
    const hidden = wrapped.length - shown.length;
    if (hidden > 0) {
      add(theme.fg("warning", `… ${hidden} more ${hidden === 1 ? "line" : "lines"}. Press e to show everything.`), "  ");
    }
    for (const detail of request.details ?? []) add(visible(detail), "  ");
    lines.push("");
    if (request.advice) {
      const { text, tone } = describeAdvice(first.advice);
      add(theme.fg(tone, text));
      lines.push("");
    }

    const rest = pending.slice(1);
    if (rest.length) {
      add("Also waiting from the same script:");
      const listed = this.expanded ? rest : rest.slice(0, GROUP_LINES);
      for (const { request: r, advice } of listed) {
        const mark = !r.advice
          ? ""
          : !advice
            ? " [reviewing]"
            : !advice.ok
              ? " [no advice]"
              : ` [suggests ${advice.assessment.outcome}, ${advice.assessment.riskLevel} risk]`;
        const room = Math.max(20, width - r.tool.length - mark.length - 6);
        add(`- ${visible(r.tool)}: ${this.expanded ? visible(r.target) : oneLine(r.target, room)}${theme.fg("muted", mark)}`, "  ");
      }
      if (rest.length > listed.length) {
        add(theme.fg("warning", `… and ${rest.length - listed.length} more. Press e to show everything.`), "  ");
      }
      lines.push("");
    }

    this.options.forEach(({ label }, i) => {
      const active = i === this.selected;
      const text = `${active ? "> " : "  "}${i + 1}. ${label}`;
      add(active ? theme.fg("accent", text) : text);
    });
    if (this.note) {
      lines.push("", theme.fg("muted", "What should the agent know?"), ...this.note.render(width));
    }
    lines.push("");
    const others = this.view.othersWaiting();
    if (others > 0) add(theme.fg("muted", `${others} more ${others === 1 ? "prompt waits" : "prompts wait"} after this one.`));
    add(
      theme.fg(
        "dim",
        this.note
          ? "Enter sends the denial · Esc goes back"
          : "↑↓ or a number to choose · Enter to confirm · Esc to deny",
      ),
    );
    lines.push(theme.fg("warning", "─".repeat(width)));
    return lines.map((line) => truncateToWidth(line, width));
  }

  handleInput(data: string): void {
    if (this.finished) return;
    if (this.note) {
      if (this.keybindings.matches(data, "tui.select.cancel")) this.note = undefined;
      else this.note.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const count = this.options.length;
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.selected = this.selected <= 0 ? count - 1 : this.selected - 1;
    } else if (this.keybindings.matches(data, "tui.select.down")) {
      this.selected = (this.selected + 1) % count;
    } else if (/^[1-9]$/.test(data) && Number(data) <= count) {
      this.selected = Number(data) - 1;
    } else if (data === "e") {
      this.expanded = !this.expanded;
    } else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const result = this.options[this.selected]?.result();
      if (result === "note") this.openNote();
      else if (result?.all && !this.expanded) this.expanded = true; // Show them before they can all be allowed.
      else if (result) return this.finish(result);
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      return this.finish({ answer: { choice: "deny" } });
    } else {
      return;
    }
    this.tui.requestRender();
  }

  private openNote(): void {
    const note = new Input({ placeholder: "optional" });
    note.focused = this.focusedValue;
    note.onSubmit = (value) => {
      const text = value.trim();
      this.finish({ answer: { choice: "deny", ...(text ? { note: text } : {}) } });
    };
    this.note = note;
  }

  /** The calls on offer changed: a choice made for the old list must not count for the new one. */
  private refresh(): void {
    if (this.finished) return;
    const shape = this.shapeOf();
    if (shape !== this.shape) {
      this.shape = shape;
      this.options = optionsFor(this.view.pending());
      this.selected = -1;
      this.note = undefined;
    }
    this.tui.requestRender();
  }

  private shapeOf(): string {
    return this.view
      .pending()
      .map(({ request }) => `${request.tool}\0${request.target}`)
      .join("\u0001");
  }

  private vanish(): void {
    this.finish({ answer: { choice: "unanswered", reason: "the call ended before you answered" } });
  }

  private finish(result: Result): void {
    if (this.finished) return;
    this.finished = true;
    this.done(result);
  }
}

/** RPC clients get a plain select, which cannot change once it is open, so the advice comes first. */
async function presentAsSelect(ctx: ExtensionContext, view: PromptView): Promise<Result> {
  const waiting = view.pending()[0];
  const advice = await waiting?.request.advice?.catch(() => undefined);
  const pending = view.pending();
  const first = pending[0];
  if (!first) return { answer: { choice: "unanswered", reason: "the call ended before you answered" } };
  const { request } = first;
  const options = optionsFor(pending);
  const title = [
    `${request.subagent ? "A subagent" : "The agent"} wants to use ${visible(request.tool)}`,
    ...request.reasons.map((reason) => `Asking because: ${visible(reason)}`),
    "",
    ...(pending.length > 1
      ? pending.map(({ request: r }, i) => `${i + 1}. ${visible(r.tool)}: ${visible(r.target)}`)
      : [visible(request.target)]),
    ...(request.details ?? []).map(visible),
    ...(request.advice ? ["", describeAdvice(advice).text] : []),
  ].join("\n");
  const picked = await ctx.ui.select(
    title,
    options.map(({ label }) => label),
    { signal: view.signal, blockedKind: "permission" },
  );
  if (view.signal.aborted) return { answer: { choice: "unanswered", reason: "the call ended before you answered" } };
  const result = options.find(({ label }) => label === picked)?.result();
  if (!result) return { answer: { choice: "deny" } };
  if (result !== "note") return result;
  const note = (await ctx.ui.input("What should the agent know?", "", { signal: view.signal }))?.trim();
  return { answer: { choice: "deny", ...(note ? { note } : {}) } };
}
