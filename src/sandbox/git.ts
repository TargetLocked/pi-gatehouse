/**
 * Keep git usable in the sandbox.
 *
 * On Linux a file that must not be created gets a placeholder in its place
 * while a command runs. For the project those are names like `.bashrc` and
 * `.vscode`, and `git add -A` fails on them. So git is told to ignore the
 * placeholders, on top of what you ignore everywhere.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";

/** What sandbox-runtime protects in the working directory. */
const RUNTIME_PROTECTED = [
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
  ".vscode",
  ".idea",
  ".claude/commands",
  ".claude/agents",
];

/** The first part of each closed path in `cwd` that doesn't exist: where a placeholder will be. */
export function placeholders(cwd: string, closed: readonly string[]): string[] {
  const found = new Set<string>();
  for (const path of [...RUNTIME_PROTECTED.map((name) => join(cwd, name)), ...closed]) {
    const inside = relative(cwd, path);
    if (!inside || inside.startsWith("..") || inside.startsWith("/")) continue;
    const missing = firstMissing(path);
    if (missing) found.add(missing);
  }
  return [...found];
}

/** The first part of an absolute path that doesn't exist, if any. A closed path gets its placeholder there. */
export function firstMissing(path: string): string | undefined {
  if (isPresent(path)) return undefined;
  const parent = dirname(path);
  return parent === path ? path : (firstMissing(parent) ?? path);
}

/** The text of an ignore file: yours, then the placeholders. */
export function ignoreFile(cwd: string, paths: readonly string[], own: string): string {
  const root = repositoryRoot(cwd);
  return [own.trimEnd(), ...paths.map((path) => `/${escape(relative(root, path))}`), ""].join("\n");
}

/**
 * Your own global ignore rules, or undefined when the repository names a file
 * of its own, which git would then no longer read.
 */
export function ownIgnoreRules(cwd: string, home = homedir()): string | undefined {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["config", ...args, "--get", "core.excludesFile"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }).trim();
    } catch {
      return "";
    }
  };
  if (git("--local")) return undefined;
  const file = git("--global", "--type=path") || join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "git/ignore");
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Shell lines that add one more git setting to whatever the environment has. */
export function useIgnoreFile(quotedFile: string): string {
  return [
    "export GIT_CONFIG_COUNT=$(( ${GIT_CONFIG_COUNT:-0} + 1 ))",
    'export "GIT_CONFIG_KEY_$(( GIT_CONFIG_COUNT - 1 ))=core.excludesFile"',
    `export "GIT_CONFIG_VALUE_$(( GIT_CONFIG_COUNT - 1 ))="${quotedFile}`,
    "",
  ].join("\n");
}

function repositoryRoot(cwd: string): string {
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return folder;
    if (dirname(folder) === folder) return cwd;
  }
}

function escape(path: string): string {
  return path.replace(/[\\*?[\]!# ]/g, "\\$&");
}

function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
