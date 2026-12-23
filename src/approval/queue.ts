/**
 * Approval prompts, one at a time. Calls from the main session and from its
 * in-process subagents wait in the same queue, and calls that wait together
 * from one codemode script can be answered together.
 */

import type { ReviewResult } from "../reviewer/review";
import type { Surface } from "../types";

export interface RuleOffer {
  surface: Surface;
  pattern: string;
}

export interface PromptRequest {
  tool: string;
  /** What the call acts on, in full. */
  target: string;
  /** Why you are being asked. */
  reasons: string[];
  cwd: string;
  subagent: boolean;
  /** Extra lines to show, such as the agent's reason for leaving the sandbox. */
  details?: string[];
  /** Allow rules that would answer this and future calls. Empty when none can. */
  offers: RuleOffer[];
  /** The reviewer's advice, when there is a reviewer. */
  advice?: Promise<ReviewResult>;
  /** Calls with the same key come from one script. */
  group?: string;
  signal?: AbortSignal;
}

export type PromptAnswer =
  | { choice: "once" | "session" | "always" }
  | { choice: "deny"; note?: string }
  | { choice: "unanswered"; reason: string };

export interface PendingPrompt {
  request: PromptRequest;
  advice?: ReviewResult;
}

export interface PromptView {
  /** The prompt to answer first, then the others waiting from the same script. */
  pending(): readonly PendingPrompt[];
  /** How many more prompts wait besides these. */
  othersWaiting(): number;
  /** Called when `pending()` or an advice changes. */
  onChange(listener: () => void): void;
  /** Aborts when nothing is left to answer. */
  signal: AbortSignal;
}

/** Shows the view and resolves with an answer for `all` pending prompts or the first. */
export type Presenter = (view: PromptView) => Promise<{ answer: PromptAnswer; all?: readonly PendingPrompt[] }>;

interface Entry extends PendingPrompt {
  settle(answer: PromptAnswer): void;
}

export class ApprovalQueue {
  private waiting: Entry[] = [];
  private presenting = false;
  private listeners = new Set<() => void>();

  constructor(private readonly presenter: () => Presenter | undefined) {}

  ask(request: PromptRequest): Promise<PromptAnswer> {
    return new Promise((resolve) => {
      let settled = false;
      const entry: Entry = {
        request,
        settle: (answer) => {
          if (settled) return;
          settled = true;
          request.signal?.removeEventListener("abort", cancel);
          this.waiting = this.waiting.filter((other) => other !== entry);
          resolve(answer);
          this.changed();
        },
      };
      const cancel = () => entry.settle({ choice: "unanswered", reason: "the call was cancelled before you answered" });
      if (request.signal?.aborted) return cancel();
      request.signal?.addEventListener("abort", cancel, { once: true });
      request.advice?.then(
        (advice) => {
          entry.advice = advice;
          this.changed();
        },
        () => {},
      );
      this.waiting.push(entry);
      this.changed();
      void this.pump();
    });
  }

  /** Withdraw every prompt of one script, for example when its deadline passed. */
  cancelGroup(group: string, reason: string): void {
    for (const entry of [...this.waiting]) {
      if (entry.request.group === group) entry.settle({ choice: "unanswered", reason });
    }
  }

  cancelAll(reason: string): void {
    for (const entry of [...this.waiting]) entry.settle({ choice: "unanswered", reason });
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private async pump(): Promise<void> {
    if (this.presenting) return;
    this.presenting = true;
    try {
      for (let first = this.waiting[0]; first; first = this.waiting[0]) await this.present(first);
    } finally {
      this.presenting = false;
    }
  }

  private async present(first: Entry): Promise<void> {
    const present = this.presenter();
    if (!present) return first.settle({ choice: "unanswered", reason: "there is no screen to ask on" });

    const group = first.request.group;
    const pending = () => {
      if (!this.waiting.includes(first)) return [];
      if (group === undefined) return [first];
      return [first, ...this.waiting.filter((entry) => entry !== first && entry.request.group === group)];
    };
    const gone = new AbortController();
    const own = new Set<() => void>();
    const watch = () => {
      if (!this.waiting.includes(first)) gone.abort();
    };
    this.listeners.add(watch);
    try {
      const { answer, all } = await present({
        pending,
        othersWaiting: () => this.waiting.length - pending().length,
        onChange: (listener) => {
          own.add(listener);
          this.listeners.add(listener);
        },
        signal: gone.signal,
      });
      // Only the calls that were on screen get the shared answer.
      for (const entry of all ?? [first]) (entry as Entry).settle(answer);
    } catch (error) {
      first.settle({ choice: "unanswered", reason: `the prompt failed: ${(error as Error).message}` });
    } finally {
      this.listeners.delete(watch);
      for (const listener of own) this.listeners.delete(listener);
    }
  }
}
