/**
 * Path patterns.
 *
 * A pattern names a place and covers everything beneath it, so `~/.ssh`,
 * `~/.ssh/` and `~/.ssh/**` mean the same. That is also how the sandbox reads
 * a path, so one rule means the same thing in Pi's file tools and in bash.
 *
 *   ./src        relative to the project
 *   ~/.ssh       relative to the home folder
 *   /etc         absolute
 *   ** /.env     (without the space) a `.env` anywhere
 *
 * `*` and `?` match within one path segment, `**` matches any number of
 * segments. Everything else, brackets included, is literal.
 */

import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface PathContext {
  cwd: string;
  home: string;
  /** macOS file systems ignore letter case by default. */
  ignoreCase?: boolean;
}

export interface PathPattern {
  source: string;
  /**
   * Segments to match from the root, without a trailing `**`. More than one
   * entry when the literal part of the pattern leads through a symlink: the
   * pattern then covers both the spelled and the real place.
   */
  variants: string[][];
  /** Whether any segment holds a wildcard. */
  hasWildcard: boolean;
  /** Set for a pattern that starts with `**`: it applies anywhere on disk. */
  anywhere: boolean;
  ignoreCase: boolean;
}

export function parsePathPattern(source: string, context: PathContext): PathPattern {
  const text = source.trim();
  if (!text) throw new Error("a path pattern cannot be empty");
  if (text.includes("\0")) throw new Error("a path pattern cannot contain a null byte");

  const rawSegments = text.split("/");
  const firstWildcard = rawSegments.findIndex(isWildcardSegment);
  const literalPart = (firstWildcard === -1 ? rawSegments : rawSegments.slice(0, firstWildcard)).join("/");
  let rest = firstWildcard === -1 ? [] : rawSegments.slice(firstWildcard).filter((s) => s !== "" && s !== ".");
  if (rest.includes("..")) throw new Error('".." cannot follow a wildcard');

  const anywhere = firstWildcard === 0 && rest[0] === "**";
  const base =
    anywhere || (firstWildcard !== -1 && literalPart === "" && text.startsWith("/"))
      ? "/"
      : expandPath(literalPart || ".", context);

  // `**` twice in a row says nothing more than once, and a trailing one is implied.
  rest = rest.filter((segment, i) => !(segment === "**" && rest[i - 1] === "**"));
  while (rest.at(-1) === "**") rest.pop();

  const variants = [segmentsOf(base).concat(rest)];
  const real = realPath(base);
  if (real !== base) variants.push(segmentsOf(real).concat(rest));

  return {
    source: text,
    variants,
    hasWildcard: rest.some(isWildcardSegment),
    anywhere,
    ignoreCase: context.ignoreCase ?? false,
  };
}

/** Resolve `~`, relative and absolute spellings to an absolute path. */
export function expandPath(path: string, context: Pick<PathContext, "cwd" | "home">): string {
  if (path === "~") return context.home;
  if (path.startsWith("~/")) return resolve(context.home, path.slice(2));
  return isAbsolute(path) ? resolve(path) : resolve(context.cwd, path);
}

/** Whether `pattern` covers the absolute path: it matches the path or a folder above it. */
export function matchesPath(pattern: PathPattern, path: string): boolean {
  const segments = segmentsOf(path);
  return pattern.variants.some((variant) => matchFrom(variant, 0, segments, 0, pattern.ignoreCase));
}

function matchFrom(pattern: string[], i: number, path: string[], j: number, ignoreCase: boolean): boolean {
  if (i === pattern.length) return true;
  const segment = pattern[i] as string;
  if (segment === "**") {
    for (let k = j; k <= path.length; k++) {
      if (matchFrom(pattern, i + 1, path, k, ignoreCase)) return true;
    }
    return false;
  }
  if (j >= path.length) return false;
  return (
    matchesSegment(segment, path[j] as string, ignoreCase) && matchFrom(pattern, i + 1, path, j + 1, ignoreCase)
  );
}

/**
 * Whether everything `inner` covers is also covered by `outer`. It may answer
 * "no" for a pair of patterns where the true answer is yes, never the other
 * way round. Callers fall back to the stricter rule on "no", so that is safe.
 */
export function coversPattern(outer: PathPattern, inner: PathPattern): boolean {
  return inner.variants.every((i) =>
    outer.variants.some((o) => coverFrom(o, 0, i, 0, outer.ignoreCase || inner.ignoreCase)),
  );
}

function coverFrom(outer: string[], i: number, inner: string[], j: number, ignoreCase: boolean): boolean {
  if (i === outer.length) return true;
  const segment = outer[i] as string;
  if (segment === "**") {
    if (coverFrom(outer, i + 1, inner, j, ignoreCase)) return true;
    return j < inner.length && coverFrom(outer, i, inner, j + 1, ignoreCase);
  }
  if (j >= inner.length || inner[j] === "**") return false;
  return coversSegment(segment, inner[j] as string, ignoreCase) && coverFrom(outer, i + 1, inner, j + 1, ignoreCase);
}

function isWildcardSegment(segment: string): boolean {
  return /[*?]/.test(segment);
}

/** Match one name against one pattern segment (`*` and `?` only). */
export function matchesSegment(pattern: string, name: string, ignoreCase = false): boolean {
  return wildcardMatch(normalize(pattern, ignoreCase), normalize(name, ignoreCase), false);
}

/** Whether `outer` matches everything `inner` (also a pattern) matches. */
export function coversSegment(outer: string, inner: string, ignoreCase = false): boolean {
  return wildcardMatch(normalize(outer, ignoreCase), normalize(inner, ignoreCase), true);
}

function normalize(text: string, ignoreCase: boolean): string {
  const composed = text.normalize("NFC");
  return ignoreCase ? composed.toLowerCase() : composed;
}

/**
 * Greedy wildcard match. With `symbolic`, the subject is itself a pattern: its
 * `*` can only be taken by a `*`, and its `?` by a `*` or a `?`.
 */
function wildcardMatch(pattern: string, subject: string, symbolic: boolean): boolean {
  let p = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < subject.length) {
    const wanted = pattern[p];
    const got = subject[s];
    if (wanted === "*") {
      star = p++;
      mark = s;
    } else if ((wanted === "?" && !(symbolic && got === "*")) || (wanted === got && !(symbolic && got === "*"))) {
      p++;
      s++;
    } else if (star !== -1) {
      p = star + 1;
      s = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

export function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}

/**
 * The real location of a path that may not exist yet: symlinks are followed in
 * the part that exists, and a dangling link is followed too, because writing
 * through one creates its target.
 */
export function realPath(path: string, depth = 0): string {
  try {
    return realpathSync.native(path);
  } catch {
    // Missing or unreadable: resolve the parent and look at the name itself.
  }
  const parent = dirname(path);
  if (parent === path || depth > 40) return path;
  const full = join(realPath(parent, depth + 1), basename(path));
  try {
    return realPath(resolve(dirname(full), readlinkSync(full)), depth + 1);
  } catch {
    return full;
  }
}
