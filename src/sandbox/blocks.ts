/**
 * Work out what the sandbox stopped, and tell the agent in words it can act on.
 */

import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import type { SandboxBlock } from "../audit/log";
import { matchesPath, realPath } from "../rules/paths";
import { firstMissing, placeholders } from "./git";
import { canWrite, type FilesystemPolicy, isHidden } from "./policy";

/** How the host callback starts its answer when a rule, or the lack of one, says no. */
export const HOST_REASON = "gatehouse:";

/** Files sandbox-runtime never lets a command write, even inside the project. */
const ALWAYS_PROTECTED =
  /(^|\/)(\.(bashrc|bash_profile|zshrc|zprofile|profile|gitconfig|gitmodules|ripgreprc|mcp\.json)|\.vscode|\.idea|\.claude\/(commands|agents)|\.git\/(hooks|config))(\/|$)/;

const MISSING =
  "a rule allows it, but the sandbox can only open what exists already. Create the file with the write tool first";

const NEW_FOLDER =
  "commands cannot create this folder, because a part of it is closed. Create the file you need in it with the write tool, then commands can write there";

const TEMP_FOLDERS = [...new Set(["/tmp", "/private/tmp", tmpdir(), realPath(tmpdir())])];

/** Places a command can always write, which the sandbox reports all the same. */
const NEVER_BLOCKED = /^(\/dev\/|\/proc\/|(\/private)?\/tmp\/claude(\/|$))/;

export interface CommandOutcome {
  command: string;
  cwd: string;
  output: string;
  failed: boolean;
  violations: string[];
  fs: FilesystemPolicy;
  scratchDir?: string;
  /** Pi's and gatehouse's own files, which no rule can open. */
  isProtected(path: string): boolean;
  /** Whether a rule names the host, as opposed to no allow rule. */
  hostHasRule(host: string, port: number | undefined): boolean;
}

export function findBlocks(outcome: CommandOutcome): SandboxBlock[] {
  const blocks = new Map<string, SandboxBlock>();
  const add = (block: SandboxBlock) => {
    const key = `${block.kind} ${block.value}`;
    if (!blocks.has(key)) blocks.set(key, block);
  };

  for (const line of outcome.violations) {
    const match = /\bdeny(?:\(\d+\))?\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, operation, rest] = match as unknown as [string, string, string];
    if (operation.startsWith("network")) {
      const target = /^\[?([^\s\]]+?)\]?:(\d+)(?:\s|$)/.exec(rest);
      if (!target) continue;
      const [, host, port] = target as unknown as [string, string, string];
      const reason = /\((.*)\)\s*$/.exec(rest)?.[1];
      // Anything but our own answer is a limit of the sandbox itself, such as
      // an allowed name that leads to this machine.
      const fixed = reason && !reason.startsWith(HOST_REASON) ? reason : undefined;
      add({
        kind: "host",
        value: `${host}:${port}`,
        certain: true,
        ...(outcome.hostHasRule(host, Number(port)) ? { byRule: true } : {}),
        ...(fixed ? { fixed } : {}),
      });
    } else {
      const path = rest.replace(/ \([^)]*\)$/, "").trim();
      if (!path.startsWith("/") || NEVER_BLOCKED.test(path)) continue;
      if (operation.startsWith("file-read")) {
        add({ kind: "read", value: path, certain: true, byRule: true });
        continue;
      }
      if (operation.startsWith("file-") && !operation.startsWith("file-write")) continue;
      // The Linux monitor reports attempts, including ones that succeeded.
      const inScratch = outcome.scratchDir !== undefined && isInside(path, outcome.scratchDir);
      const fixed =
        ALWAYS_PROTECTED.test(path) || outcome.isProtected(path)
          ? "commands can never write this file, because it can run code outside the sandbox or change the rules"
          : undefined;
      // `mkdir -p` tries every folder on the way, and those that exist lose nothing.
      if (inScratch || (operation.startsWith("mkdir") && existsSync(path))) continue;
      if (!fixed && canWrite(outcome.fs, path)) {
        const folder = placeholderAround(path, outcome);
        if (folder) {
          add({ kind: "write", value: folder, certain: true, fixed: NEW_FOLDER });
          continue;
        }
        if (!outcome.failed || !outcome.fs.missing.some((p) => matchesPath(p, path)) || existsSync(path)) continue;
        add({ kind: "write", value: path, certain: true, fixed: MISSING });
        continue;
      }
      if (!fixed && TEMP_FOLDERS.some((folder) => isInside(path, folder))) {
        add({ kind: "write", value: path, certain: true, fixed: "commands have a temp folder of their own, use $TMPDIR" });
        continue;
      }
      // The slash marks a folder, which a rule for it then can create.
      const value = operation.startsWith("mkdir") ? `${path}/` : path;
      add({ kind: "write", value, certain: true, ...(fixed ? { fixed } : {}) });
    }
  }

  // Nothing reports a read of a hidden file on Linux; the command just says it
  // is missing or not permitted.
  if (outcome.failed && /permission denied|no such file|not permitted|cannot (open|access|find)/i.test(outcome.output)) {
    for (const path of pathsIn(`${outcome.command}\n${outcome.output}`, outcome.cwd)) {
      if (isHidden(outcome.fs, path) || isHidden(outcome.fs, realPath(path))) {
        add({ kind: "read", value: path, certain: false, byRule: true });
      }
    }
  }
  return [...blocks.values()];
}

/**
 * On Linux a folder that doesn't exist yet and has a closed part stays closed
 * as a whole, so `mkdir -p .agents/skills` fails because of `.agents/agents`.
 */
function placeholderAround(path: string, { cwd, failed, output, fs }: CommandOutcome): string | undefined {
  if (process.platform !== "linux" || existsSync(path) || !(failed || /read-only file system/i.test(output))) return undefined;
  const closed = fs.denyWrite.flatMap((entry) => (typeof entry === "string" ? [] : [entry.path]));
  return [...placeholders(cwd, []), ...closed.map(firstMissing)].find((folder) => folder !== undefined && isInside(path, folder));
}

/**
 * Whether a block is worth telling the agent about. Programs often try places
 * they don't need, such as Python writing its bytecode cache, and carry on.
 */
export function isRelevant(block: SandboxBlock, outcome: Pick<CommandOutcome, "failed" | "output">): boolean {
  if (block.kind !== "write") return true;
  if (/\/__pycache__\//.test(block.value)) return false;
  return outcome.failed || outcome.output.includes(block.value.replace(/\/$/, "")) || /read-only file system|not permitted/i.test(outcome.output);
}

export function explainBlocks(blocks: SandboxBlock[], canAsk = true): string {
  const lines = blocks.slice(0, 8).map((block) => {
    if (block.fixed) return `- ${block.kind === "host" ? "the host" : "writing to"} ${block.value}: ${block.fixed}`;
    switch (block.kind) {
      case "host":
        return block.byRule
          ? `- the host ${block.value}: the user's rules close it to commands`
          : `- the host ${block.value}: no rule allows it (the user can run: /gatehouse allow host ${withoutPort(block.value)})`;
      case "write":
        return `- writing to ${block.value} (the user can run: /gatehouse allow write ${block.value})`;
      default:
        return `- reading ${block.value}: the user's rules hide it from commands${block.certain ? "" : " (likely the cause of the error above)"}`;
    }
  });
  if (blocks.length > lines.length) lines.push(`- and ${blocks.length - lines.length} more`);
  return [
    "[gatehouse] The sandbox blocked part of this command:",
    ...lines,
    `Find another way that stays inside the sandbox. If the task cannot be done without it, ${canAsk ? "tell the user which permission you need and why, and wait" : "carry on with the rest, and list at the end which permission you needed and why"}. Do not try to get around the sandbox.`,
  ].join("\n");
}

export function withoutPort(host: string): string {
  return host.replace(/:\d+$/, "");
}

function pathsIn(text: string, cwd: string): Set<string> {
  const paths = new Set<string>();
  for (const raw of text.split(/[\s"'`=<>|;&()]+/)) {
    const token = raw.replace(/[:,]+$/, "").replace(/^\$(HOME|\{HOME\})(?=\/|$)/, "~");
    if (!token || token.startsWith("-") || token.length > 1_000) continue;
    const expanded = token === "~" || token.startsWith("~/") ? homedir() + token.slice(1) : token;
    paths.add(isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded));
    if (paths.size >= 2_000) break;
  }
  return paths;
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}
