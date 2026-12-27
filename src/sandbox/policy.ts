/**
 * Translate the rules into what sandbox-runtime understands.
 *
 * The sandbox knows no `ask` or `auto`: a place is open or it isn't. Reads are
 * open unless a rule denies them (or would ask), writes are closed unless the
 * place is in the project, a temp folder, or allowed by a rule.
 *
 * What the sandbox cannot express splits in two. A rule that would leave a
 * place more open than you wrote is an error, and bash falls back to
 * `sandbox.ifUnavailable`. A rule that only leaves it more closed is a note.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { coversPattern, matchesPath, type PathPattern, parsePathPattern, segmentsOf } from "../rules/paths";
import type { CompiledPathRule, Policy } from "../rules/policy";
import { type Action, isStricter } from "../types";

/** sandbox-runtime's path entry: a glob string, or a path taken literally. */
export type SandboxPath = string | { path: string; literal: true };

export interface FilesystemPolicy {
  denyRead: SandboxPath[];
  allowRead: SandboxPath[];
  allowWrite: SandboxPath[];
  denyWrite: SandboxPath[];
  /** The same as patterns, to tell which places a command could reach. */
  patterns: { unreadable: PathPattern[]; readable: PathPattern[]; writable: PathPattern[]; unwritable: PathPattern[] };
  /** Folders a rule opens that don't exist yet. Linux can only open them once they do. */
  createFolders: string[];
  /** Other open places that don't exist yet, which Linux therefore leaves closed. */
  missing: PathPattern[];
  /** The same in words, for the reviewer and for messages. */
  writable: string[];
  unreadable: string[];
  /** Rules the sandbox applies only in part, with the reason. */
  notes: string[];
  /** Rules that would be weaker inside the sandbox than you wrote them. */
  errors: string[];
}

export interface TranslateOptions {
  platform: NodeJS.Platform;
  /** Folders every command may write to: the project and git's own. */
  writeRoots: string[];
  /** Places inside those that stay closed, such as the hooks of a git folder outside the project. */
  closedPaths?: string[];
}

export function translatePolicy(policy: Policy, options: TranslateOptions): FilesystemPolicy {
  const result: FilesystemPolicy = {
    denyRead: [],
    allowRead: [],
    allowWrite: [],
    denyWrite: [],
    patterns: { unreadable: [], readable: [], writable: [], unwritable: [] },
    createFolders: [],
    missing: [],
    writable: [],
    unreadable: [],
    notes: [],
    errors: [],
  };
  translateReads(policy, options, result);
  translateWrites(policy, options, result);
  return result;
}

function translateReads(policy: Policy, options: TranslateOptions, result: FilesystemPolicy): void {
  const rules = effectiveRules(policy, "read");
  const denied = rules.filter(({ action }) => isClosed(action));
  for (const { pattern, action } of denied) {
    const problem = unsupportedWildcard(pattern, options, "read");
    if (problem) {
      result.errors.push(`read "${pattern.source}": ${action} ${problem}`);
      continue;
    }
    result.denyRead.push(...toEntries(pattern, options, policy.context.cwd));
    result.patterns.unreadable.push(pattern);
    result.unreadable.push(`${pattern.source} (${action})`);
    if (pattern.anywhere && options.platform === "linux") {
      result.notes.push(
        `read "${pattern.source}": bash is only kept from matching files that are under the project when the command starts`,
      );
    } else if (pattern.hasWildcard && options.platform === "linux") {
      result.notes.push(`read "${pattern.source}": a matching file created while a command runs is not covered`);
    }
  }
  // An open rule inside a closed one is an exception to it. Closed rules inside
  // that exception stay closed: sandbox-runtime applies them after it.
  for (const { pattern, action } of rules) {
    if (isClosed(action) || !denied.some((d) => coversPattern(d.pattern, pattern))) continue;
    if (unsupportedWildcard(pattern, options, "read")) continue;
    result.patterns.readable.push(pattern);
    result.allowRead.push(...toEntries(pattern, options, policy.context.cwd));
  }
}

function translateWrites(policy: Policy, options: TranslateOptions, result: FilesystemPolicy): void {
  const rules = effectiveRules(policy, "write");
  const roots = options.writeRoots.map((path) => parsePathPattern(path, policy.context));
  const inRoot = (pattern: PathPattern) => roots.some((root) => coversPattern(root, pattern));
  const closed = rules.filter(({ action }) => isClosed(action));
  // `auto` leaves a place as it was: open inside a root, closed elsewhere.
  const openRules = rules.filter(
    ({ pattern, action }) => action === "allow" || (action === "auto" && inRoot(pattern)),
  );
  // A rule can close a whole root, such as `"deny": ["./**"]` for a read-only project.
  const openRoots = roots.filter((root) => !closed.some((c) => coversPattern(c.pattern, root)));

  // Everything is closed by default, so a closed rule only matters where it
  // takes something away from an open place.
  const open = [...openRoots, ...openRules.map(({ pattern }) => pattern)];
  const denied = closed.filter(({ pattern }) =>
    open.some((o) => overlaps(o, pattern) && !coversPattern(pattern, o)),
  );
  for (const { pattern, action } of denied) {
    const problem = unsupportedWildcard(pattern, options, "write");
    if (problem) {
      result.errors.push(`write "${pattern.source}": ${action} ${problem}`);
      continue;
    }
    result.denyWrite.push(...toEntries(pattern, options, policy.context.cwd));
    result.patterns.unwritable.push(pattern);
  }

  for (const pattern of openRoots) {
    result.allowWrite.push(...toEntries(pattern, options, policy.context.cwd));
    result.patterns.writable.push(pattern);
    result.writable.push(pattern.source);
  }
  for (const { pattern, action } of openRules) {
    if (action === "auto" && openRoots.some((root) => coversPattern(root, pattern))) continue;
    const blocker = denied.find((d) => coversPattern(d.pattern, pattern));
    const problem = blocker
      ? `is an exception inside "${blocker.pattern.source}", which the sandbox cannot make`
      : unsupportedWildcard(pattern, options, "write");
    if (problem) {
      result.notes.push(`write "${pattern.source}": ${action} ${problem}, so bash cannot write there`);
      continue;
    }
    if (options.platform === "linux" && !pattern.variants.some((v) => existsSync(`/${v.join("/")}`))) {
      // `~/.npm/` with the slash says it is a folder, so it can be made. A bare
      // name could be either.
      if (/\/(\*\*)?$/.test(pattern.source)) {
        result.createFolders.push(`/${(pattern.variants.at(-1) as string[]).join("/")}`);
      } else if (!openRoots.some((root) => coversPattern(root, pattern))) {
        result.missing.push(pattern);
      }
    }
    result.allowWrite.push(...toEntries(pattern, options, policy.context.cwd));
    result.patterns.writable.push(pattern);
    result.writable.push(pattern.source);
  }
  const extra = (options.closedPaths ?? []).map((path) => parsePathPattern(path, policy.context));
  for (const pattern of [...policy.protectedPaths, ...extra]) {
    result.denyWrite.push(...toEntries(pattern, options, policy.context.cwd));
    result.patterns.unwritable.push(pattern);
  }
}

/** Why the sandbox can't take a pattern with a wildcard, if it can't. */
function unsupportedWildcard(
  pattern: PathPattern,
  options: TranslateOptions,
  surface: "read" | "write",
): string | undefined {
  if (!pattern.hasWildcard) return undefined;
  if (surface === "write" && options.platform === "linux") {
    return "uses a wildcard, and the Linux sandbox only takes plain paths for writing";
  }
  if (/[[\]]/.test(pattern.source)) return "mixes a wildcard with brackets, which the sandbox would misread";
  return undefined;
}

interface EffectiveRule {
  pattern: PathPattern;
  action: Action;
}

/**
 * The rules with the defaults resolved the way `Policy` does it: a default
 * counts only where none of your rules covers it, and the project's rules can
 * only tighten.
 */
function effectiveRules(policy: Policy, surface: "read" | "write"): EffectiveRule[] {
  const all = policy.pathRules(surface);
  const own = all.filter(({ rule }) => rule.origin === "global" || rule.origin === "session");
  const effective: EffectiveRule[] = [];
  for (const entry of all) {
    const { rule, pattern } = entry;
    if (rule.origin === "default" && own.some((o) => coversPattern(o.pattern, pattern))) continue;
    // Something at least as specific, from a later layer, may name the same place.
    const twin = all.find(
      (other) =>
        other !== entry &&
        coversPattern(other.pattern, pattern) &&
        coversPattern(pattern, other.pattern) &&
        replaces(other, entry),
    );
    if (twin) continue;
    if (rule.origin === "project" && !isClosed(rule.action)) continue;
    effective.push({ pattern, action: rule.action });
  }
  return effective;
}

const RANK = { default: 0, global: 1, project: 1, session: 2, "built-in": 3 } as const;

function replaces(other: CompiledPathRule, entry: CompiledPathRule): boolean {
  const rank = RANK[other.rule.origin] - RANK[entry.rule.origin];
  return rank > 0 || (rank === 0 && isStricter(other.rule.action, entry.rule.action));
}

function isClosed(action: Action): boolean {
  return action === "ask" || action === "deny";
}

export function canWrite(fs: FilesystemPolicy, path: string): boolean {
  const { writable, unwritable } = fs.patterns;
  return writable.some((p) => matchesPath(p, path)) && !unwritable.some((p) => matchesPath(p, path));
}

/** Whether a rule hides this path from a sandboxed command. */
export function isHidden(fs: FilesystemPolicy, path: string): boolean {
  const { unreadable, readable } = fs.patterns;
  const hiding = unreadable.filter((p) => matchesPath(p, path));
  // An exception counts unless something closed sits inside it.
  return hiding.some(
    (closed) => !readable.some((open) => matchesPath(open, path) && coversPattern(closed, open)),
  );
}

/** Whether two patterns can both match one path. Errs on the side of yes. */
function overlaps(a: PathPattern, b: PathPattern): boolean {
  return a.variants.some((x) =>
    b.variants.some((y) => {
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const [left, right] = [x[i] as string, y[i] as string];
        if (/[*?]/.test(left) || /[*?]/.test(right)) return true;
        if (left !== right) return false;
      }
      return true;
    }),
  );
}

function toEntries(pattern: PathPattern, options: TranslateOptions, cwd: string): SandboxPath[] {
  if (!pattern.hasWildcard) {
    return pattern.variants.map((segments) => ({ path: `/${segments.join("/")}`, literal: true as const }));
  }
  // On Linux a glob needs a real folder to start from, or it is skipped.
  const bases = options.platform === "linux" && pattern.anywhere ? new Set([cwd, realpathOr(cwd)]) : [""];
  return [...bases]
    .flatMap((base) => pattern.variants.map((segments) => `${base}/${segments.join("/")}`))
    .flatMap((glob) => [glob, `${glob}/**`]);
}

function realpathOr(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * Git's folder when it lies outside the project (a worktree, a submodule, or a
 * session started in a subfolder), so that `git commit` works in the sandbox.
 * Look this up when the session starts: later, a command could have planted a
 * `.git` file that points elsewhere.
 */
export function findGitFolders(cwd: string): string[] {
  for (let folder = cwd; ; folder = dirname(folder)) {
    const candidate = join(folder, ".git");
    if (existsSync(candidate)) {
      const gitDir = statSync(candidate).isDirectory() ? candidate : gitDirFromFile(candidate);
      if (!gitDir || !existsSync(join(gitDir, "HEAD"))) return [];
      const folders = [gitDir];
      const common = join(gitDir, "commondir");
      if (existsSync(common)) {
        const shared = resolve(gitDir, readFileSync(common, "utf8").trim());
        if (existsSync(join(shared, "HEAD")) && existsSync(join(shared, "objects"))) folders.push(shared);
      }
      return folders.filter((path) => !isWithin(path, cwd));
    }
    if (dirname(folder) === folder) return [];
  }
}

function gitDirFromFile(file: string): string | undefined {
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(file, "utf8"))?.[1];
  if (!target) return undefined;
  return isAbsolute(target) ? target : resolve(dirname(file), target);
}

function isWithin(path: string, folder: string): boolean {
  const [inner, outer] = [segmentsOf(path), segmentsOf(folder)];
  return outer.every((segment, i) => segment === inner[i]);
}

/** Files in a git folder that run code outside the sandbox if a command writes them. */
export function gitCodePaths(gitFolder: string, allowConfig = false): string[] {
  return ["hooks", ...(allowConfig ? [] : ["config", "config.worktree"])]
    .map((name) => join(gitFolder, name))
    .filter((path) => existsSync(path));
}
