/** Shared vocabulary of the three modules (rules, reviewer, sandbox). */

export const ACTIONS = ["allow", "auto", "ask", "deny"] as const;
/** What a rule says. `auto` hands the decision to the reviewer. */
export type Action = (typeof ACTIONS)[number];

const STRICTNESS: Record<Action, number> = { allow: 0, auto: 1, ask: 2, deny: 3 };

export function isAction(value: unknown): value is Action {
  return typeof value === "string" && (ACTIONS as readonly string[]).includes(value);
}

export function isStricter(a: Action, b: Action): boolean {
  return STRICTNESS[a] > STRICTNESS[b];
}

export function strictest(first: Action, ...rest: Action[]): Action {
  return rest.reduce((worst, action) => (isStricter(action, worst) ? action : worst), first);
}

export const SURFACES = ["tools", "read", "write", "hosts"] as const;
/** The four things rules can name. */
export type Surface = (typeof SURFACES)[number];

/** Where a rule came from. */
export type RuleOrigin = "default" | "global" | "project" | "session" | "built-in";

export interface Rule {
  surface: Surface;
  pattern: string;
  action: Action;
  origin: RuleOrigin;
  /** The config file, for `global` and `project` rules. */
  file?: string;
}

/** Who made the final decision about a call. */
export type DecisionSource = "rule" | "auto" | "manual" | "sandbox" | "unanswered" | "off";

/** The session-wide switch. */
export type Mode = "normal" | "prompt" | "unattended" | "off";
