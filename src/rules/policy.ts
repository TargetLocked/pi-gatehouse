/**
 * The rules module: which rule applies to a tool name, a path or a host.
 *
 * - The most specific matching rule wins. A rule counts as more specific only
 *   when the other rule covers everything it covers. When neither covers the
 *   other, the stricter one wins.
 * - The built-in defaults only speak where none of your own rules match.
 * - A project's own rules can only make the result stricter.
 */

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import { type Action, isStricter, type Rule, type Surface } from "../types";
import {
  coversHost,
  type HostPattern,
  type HostTarget,
  isLocalHost,
  matchesHost,
  parseHostPattern,
} from "./hosts";
import {
  coversPattern,
  coversSegment,
  matchesPath,
  matchesSegment,
  type PathContext,
  type PathPattern,
  parsePathPattern,
  realPath,
} from "./paths";

/** What the extension assumes until a rule says otherwise. */
export const DEFAULT_RULES: Rule[] = [
  { surface: "tools", pattern: "codemode", action: "allow", origin: "default" },
  { surface: "tools", pattern: "tool_search", action: "allow", origin: "default" },
  { surface: "read", pattern: "./**", action: "allow", origin: "default" },
  { surface: "read", pattern: "**/.env", action: "auto", origin: "default" },
  { surface: "read", pattern: "**/.env.*", action: "auto", origin: "default" },
  // What these say takes effect later, past the reviewer: subagent extensions
  // let an agent file or a workflow leave out extensions, gatehouse included,
  // and the text of a prompt template counts as the user's own words.
  ...[`${CONFIG_DIR_NAME}/agents`, `${CONFIG_DIR_NAME}/workflows`, `${CONFIG_DIR_NAME}/prompts`, ".agents/agents", ".agents/workflows"].map(
    (path): Rule => ({ surface: "write", pattern: `./${path}`, action: "ask", origin: "default" }),
  ),
];

const ORIGIN_RANK = { default: 0, global: 1, project: 1, session: 2, "built-in": 3 } as const;

interface Compiled<P> {
  rule: Rule;
  pattern: P;
}

export type CompiledPathRule = Compiled<PathPattern>;

export interface PolicyOptions extends PathContext {
  rules: Rule[];
  /** Rules you added for this session, read fresh for every question. */
  sessionRules?: () => readonly Rule[];
  /** Paths the agent may never write, whatever the rules say. */
  protectedPaths?: string[];
}

export class Policy {
  readonly context: PathContext;
  readonly issues: string[] = [];
  readonly protectedPaths: PathPattern[];
  private readonly tools: Compiled<string>[] = [];
  private readonly paths: Record<"read" | "write", CompiledPathRule[]> = { read: [], write: [] };
  private readonly hosts: Compiled<HostPattern>[] = [];
  private readonly sessionRules: () => readonly Rule[];
  private readonly sessionCache = new WeakMap<Rule, Compiled<PathPattern | HostPattern | string>>();

  constructor(options: PolicyOptions) {
    this.context = { cwd: options.cwd, home: options.home, ignoreCase: options.ignoreCase };
    this.sessionRules = options.sessionRules ?? (() => []);
    this.protectedPaths = (options.protectedPaths ?? []).map((path) => parsePathPattern(path, this.context));
    for (const rule of [...DEFAULT_RULES, ...options.rules]) {
      try {
        const pattern = this.compile(rule);
        if (rule.surface === "tools") this.tools.push({ rule, pattern: pattern as string });
        else if (rule.surface === "hosts") this.hosts.push({ rule, pattern: pattern as HostPattern });
        else this.paths[rule.surface].push({ rule, pattern: pattern as PathPattern });
      } catch (error) {
        this.issues.push(
          `${rule.file ? `${rule.file}: ` : ""}rule ${rule.surface} "${rule.pattern}": ${(error as Error).message}`,
        );
      }
    }
  }

  tool(name: string): Rule | undefined {
    return this.resolve(
      this.withSession("tools", this.tools),
      (pattern) => matchesSegment(pattern, name),
      (outer, inner) => coversSegment(outer, inner),
    );
  }

  /**
   * The rule for an absolute path. Both the path as spelled and the place it
   * leads to through symlinks are looked up, and the stricter answer counts,
   * so a link inside the project does not open a file outside it.
   */
  path(surface: "read" | "write", path: string): { rule?: Rule; escapes: boolean } {
    const real = realPath(path);
    if (surface === "write" && this.isProtected(path, real)) {
      return { rule: { surface, pattern: path, action: "deny", origin: "built-in" }, escapes: false };
    }
    const spelled = this.lookupPath(surface, path);
    if (real === path) return { rule: spelled, escapes: false };
    const actual = this.lookupPath(surface, real);
    if (spelled === actual) return { rule: spelled, escapes: false };
    const a = spelled?.action ?? "auto";
    const b = actual?.action ?? "auto";
    // An unmatched real place leaves the call to the tool rule or the reviewer,
    // even when the link itself sits somewhere allowed.
    if (isStricter(b, a) || (a === b && !spelled)) return { rule: actual, escapes: true };
    return { rule: spelled, escapes: true };
  }

  host(target: HostTarget): Rule | undefined {
    const usable = this.withSession("hosts", this.hosts).filter(
      ({ rule, pattern }) =>
        !(rule.action === "allow" && (pattern.host === "*" || pattern.subdomains) && isLocalHost(target.host)),
    );
    return this.resolve(usable, (pattern) => matchesHost(pattern, target), coversHost);
  }

  isProtected(path: string, real = realPath(path)): boolean {
    return this.protectedPaths.some((pattern) => matchesPath(pattern, path) || matchesPath(pattern, real));
  }

  /** Every rule for a path surface, for the sandbox to translate. */
  pathRules(surface: "read" | "write"): CompiledPathRule[] {
    return this.withSession(surface, this.paths[surface]);
  }

  /** What your deny rules cover, as written, for the reviewer. */
  denied(): { read?: string[]; write?: string[]; hosts?: string[] } {
    const list = <P>(rules: Compiled<P>[], covers: (outer: P, inner: P) => boolean) =>
      rules
        .filter(({ rule }) => rule.action === "deny")
        .map(({ rule, pattern }) => {
          const open = rules.filter(
            (other) =>
              other.rule.action !== "deny" &&
              other.rule.origin !== "default" &&
              covers(pattern, other.pattern) &&
              !covers(other.pattern, pattern),
          );
          return open.length ? `${rule.pattern} (except ${open.map((other) => other.rule.pattern).join(", ")})` : rule.pattern;
        });
    const all = {
      read: list(this.pathRules("read"), coversPattern),
      write: list(this.pathRules("write"), coversPattern),
      hosts: list(this.withSession("hosts", this.hosts), coversHost),
    };
    return Object.fromEntries(Object.entries(all).filter(([, patterns]) => patterns.length));
  }

  private lookupPath(surface: "read" | "write", path: string): Rule | undefined {
    return this.resolve(this.withSession(surface, this.paths[surface]), (p) => matchesPath(p, path), coversPattern);
  }

  private resolve<P>(
    rules: Compiled<P>[],
    matches: (pattern: P) => boolean,
    covers: (outer: P, inner: P) => boolean,
  ): Rule | undefined {
    const matching = rules.filter(({ pattern }) => matches(pattern));
    const from = (...origins: string[]) => matching.filter(({ rule }) => origins.includes(rule.origin));
    const own = pickWinner(from("global", "session"), covers) ?? pickWinner(from("default"), covers);
    // The project gets a say of its own. A session rule you added can still
    // carve an exception out of it, because that came from you.
    const project = from("project").length ? pickWinner(from("project", "session"), covers) : undefined;
    if (project?.origin === "project" && isStricter(project.action, own?.action ?? "allow")) {
      // `auto` from a project must not loosen an unmatched call, and it doesn't:
      // unmatched already means auto.
      return project;
    }
    return own;
  }

  private withSession<P>(surface: Surface, rules: Compiled<P>[]): Compiled<P>[] {
    const extra: Compiled<P>[] = [];
    for (const rule of this.sessionRules()) {
      if (rule.surface !== surface) continue;
      let compiled = this.sessionCache.get(rule);
      if (!compiled) {
        try {
          compiled = { rule, pattern: this.compile(rule) };
        } catch {
          continue; // Session rules are checked when they are added.
        }
        this.sessionCache.set(rule, compiled);
      }
      extra.push(compiled as Compiled<P>);
    }
    return extra.length ? [...rules, ...extra] : rules;
  }

  private compile(rule: Rule): PathPattern | HostPattern | string {
    switch (rule.surface) {
      case "tools":
        if (!rule.pattern.trim()) throw new Error("a tool pattern cannot be empty");
        return rule.pattern.trim();
      case "hosts":
        return parseHostPattern(rule.pattern);
      default:
        return parsePathPattern(rule.pattern, this.context);
    }
  }
}

function pickWinner<P>(
  matching: Compiled<P>[],
  covers: (outer: P, inner: P) => boolean,
): Rule | undefined {
  const remaining = matching.filter(
    (candidate) =>
      !matching.some((other) => {
        if (other === candidate || !covers(candidate.pattern, other.pattern)) return false;
        // `other` is at least as specific. The same place named twice goes to
        // the later layer, and within one layer to the stricter rule.
        if (!covers(other.pattern, candidate.pattern)) return true;
        const rank = ORIGIN_RANK[other.rule.origin] - ORIGIN_RANK[candidate.rule.origin];
        return rank > 0 || (rank === 0 && isStricter(other.rule.action, candidate.rule.action));
      }),
  );
  return remaining.reduce<Rule | undefined>(
    (worst, { rule }) => (worst === undefined || isStricter(rule.action, worst.action) ? rule : worst),
    undefined,
  );
}

export function describeRule(rule: Rule): string {
  if (rule.origin === "built-in") return "built-in protection of Pi's and gatehouse's own files";
  return `${rule.surface} "${rule.pattern}": ${rule.action} (${rule.origin})`;
}

export function actionOf(rule: Rule | undefined): Action {
  return rule?.action ?? "auto";
}
