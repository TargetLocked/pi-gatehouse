/**
 * What the reviewer may look up before it answers: read a file, list a folder,
 * search for a text. Everything happens in this process with plain file reads.
 * There is no shell, no network and no pattern language, and every answer has
 * a size limit.
 *
 * Whatever is opened here goes to the reviewer's model, so the user's read
 * rules decide what can be opened. See `CheckAccess`.
 */

import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { redact } from "../audit/redact";
import { expandPath, realPath } from "../rules/paths";

export interface CheckAccess {
  cwd: string;
  home: string;
  /** Why a path stays closed to the reviewer, or nothing when it may be opened. */
  refuse(path: string): string | undefined;
  /** A call that is cleared to change this file and has not finished. */
  pendingChange(path: string): PendingChange | undefined;
}

export interface PendingChange {
  /** The call, in words. */
  call: string;
  /** What the file will hold, when the call replaces all of it. */
  content?: string;
  /** Otherwise, the arguments of the call. */
  change?: string;
}

export interface CheckResult {
  text: string;
  isError: boolean;
}

const READ_CHARS = 10_000;
const READ_BYTES = 2 * 1024 * 1024;
const LIST_ENTRIES = 200;
const SEARCH_FILES = 3_000;
const SEARCH_BYTES = 1024 * 1024;
const SEARCH_MATCHES = 50;
const SEARCH_LINE = 240;
/** Big, and never what a call is about. */
const SKIPPED_FOLDERS = new Set([".git", "node_modules"]);

const path = Type.String({ description: "Absolute, or relative to the call's cwd" });

export const CHECK_TOOLS: Tool[] = [
  {
    name: "read_file",
    description: "Read a text file, or a part of it.",
    parameters: Type.Object({
      path,
      first_line: Type.Optional(Type.Integer({ minimum: 1, description: "Where to start. Default 1" })),
    }),
  },
  {
    name: "list_folder",
    description: "List a folder with sizes and dates. For a file, show its size and date. Also tells whether a path exists.",
    parameters: Type.Object({ path }),
  },
  {
    name: "search_text",
    description: "Find the lines that contain a text, in a file or in all files beneath a folder. Upper and lower case count as the same. Not a pattern.",
    parameters: Type.Object({ text: Type.String({ minLength: 1 }), path }),
  },
];

export async function runCheck(call: Pick<ToolCall, "name" | "arguments">, access: CheckAccess, signal: AbortSignal): Promise<CheckResult> {
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const wrong = (text: string): CheckResult => ({ text, isError: true });
  if (typeof args.path !== "string" || !args.path.trim() || args.path.includes("\0")) return wrong("This check needs a path.");
  const target = expandPath(args.path.trim(), access);
  const refusal = access.refuse(target);
  if (refusal) return wrong(`Not opened: ${refusal}.`);
  try {
    let text: string;
    switch (call.name) {
      case "read_file":
        text = await readText(target, typeof args.first_line === "number" ? Math.max(1, Math.floor(args.first_line)) : 1, access);
        break;
      case "list_folder":
        text = await list(target, access);
        break;
      case "search_text":
        if (typeof args.text !== "string" || !args.text) return wrong("This check needs a text to search for.");
        text = await search(target, args.text, access, signal);
        break;
      default:
        return wrong(`There is no check named ${call.name}.`);
    }
    return { text: redact(text), isError: false };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      const pending = access.pendingChange(target);
      return { text: `${target} does not exist${pending ? ` yet. ${pending.call} will create it` : ""}.`, isError: false };
    }
    return wrong(`${target} could not be opened (${code ?? (error as Error).message}).`);
  }
}

async function readText(target: string, firstLine: number, access: CheckAccess): Promise<string> {
  const pending = access.pendingChange(target);
  if (pending?.content !== undefined) {
    return `${pending.call} replaces ${target} and has not finished. It writes:\n${page(pending.content, firstLine)}`;
  }
  const { text, size } = await readStart(target, READ_BYTES);
  if (text === undefined) return `${target} is a binary file of ${size} bytes.`;
  const cut = size > READ_BYTES ? `\n(The file has ${size} bytes. Only the first ${READ_BYTES} can be read here.)` : "";
  const note = pending ? `${pending.call} changes this file and has not finished. Its arguments: ${pending.change}\nBefore that change, ` : "";
  return `${note}${target} holds:\n${page(text, firstLine)}${cut}`;
}

function page(text: string, firstLine: number): string {
  const rest = text.split("\n").slice(firstLine - 1);
  if (!rest.length) return "(no such line)";
  let shown = 0;
  let used = 0;
  while (shown < rest.length && used + (rest[shown] as string).length < READ_CHARS) used += (rest[shown++] as string).length + 1;
  if (shown === rest.length) return rest.join("\n") || "(empty)";
  if (shown === 0) return `${(rest[0] as string).slice(0, READ_CHARS)}\n(line ${firstLine} goes on)`;
  return `${rest.slice(0, shown).join("\n")}\n(${rest.length - shown} more lines, from line ${firstLine + shown})`;
}

/** The start of a regular file. No text when it is binary. */
async function readStart(target: string, limit: number): Promise<{ text?: string; size: number }> {
  // The place was cleared with its links followed, so nothing may be a link now. A pipe must not block.
  const file = await open(realPath(target), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (info.isDirectory()) throw new Error("it is a folder");
    if (!info.isFile()) throw new Error("it is not a regular file");
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    return { size: info.size, ...(bytes.subarray(0, 8_000).includes(0) ? {} : { text: bytes.toString("utf8") }) };
  } finally {
    await file.close();
  }
}

async function list(target: string, access: CheckAccess): Promise<string> {
  const info = await stat(target);
  if (!info.isDirectory()) return `${target} is a file: ${await describe(target)}`;
  const names = (await readdir(target)).sort();
  const lines: string[] = [];
  for (const name of names.slice(0, LIST_ENTRIES)) lines.push(`${name}  ${await describe(join(target, name))}`);
  if (names.length > LIST_ENTRIES) lines.push(`(${names.length - LIST_ENTRIES} more)`);
  const pending = access.pendingChange(target);
  return `${target} is a folder with ${names.length} entries${pending ? `. ${pending.call} changes it and has not finished` : ""}:\n${lines.join("\n")}`;
}

async function describe(target: string): Promise<string> {
  try {
    const info = await lstat(target);
    const kind = info.isSymbolicLink() ? `link to ${realPath(target)}` : info.isDirectory() ? "folder" : `${info.size} bytes`;
    return `${kind}, changed ${info.mtime.toISOString().slice(0, 16)}Z`;
  } catch {
    return "gone";
  }
}

async function search(root: string, wanted: string, access: CheckAccess, signal: AbortSignal): Promise<string> {
  const needle = wanted.toLowerCase();
  const matches: string[] = [];
  let files = 0;
  let closed = 0;
  let unread = 0;
  const queue = [root];
  const isFolder = (await stat(root)).isDirectory();
  while (queue.length && matches.length < SEARCH_MATCHES && files < SEARCH_FILES) {
    signal.throwIfAborted();
    const current = queue.shift() as string;
    if (current !== root && access.refuse(current)) {
      closed++;
      continue;
    }
    let children: Dirent[] | undefined;
    try {
      if (current !== root || isFolder) children = await readdir(current, { withFileTypes: true });
    } catch {
      // Not a folder, or one that cannot be opened. The read below tells.
    }
    if (children) {
      for (const child of children) {
        // Links are left out: they lead elsewhere, or in circles.
        if (child.isFile() || (child.isDirectory() && !SKIPPED_FOLDERS.has(child.name))) queue.push(join(current, child.name));
      }
      continue;
    }
    files++;
    try {
      const { text, size } = await readStart(current, SEARCH_BYTES);
      if (text === undefined || size > SEARCH_BYTES) unread++;
      if (text === undefined) continue;
      const name = isFolder ? relative(root, current) : current;
      for (const [i, line] of text.split("\n").entries()) {
        const at = line.toLowerCase().indexOf(needle);
        if (at === -1) continue;
        const from = Math.max(0, at - 80);
        matches.push(`${name}:${i + 1}: ${line.slice(from, from + SEARCH_LINE)}`);
        if (matches.length === SEARCH_MATCHES) break;
      }
    } catch {
      unread++;
    }
  }
  const notes = [
    matches.length === SEARCH_MATCHES ? "there may be more matches" : "",
    queue.length && matches.length < SEARCH_MATCHES ? `only ${SEARCH_FILES} files were searched` : "",
    closed ? `paths closed to you: ${closed}` : "",
    unread ? `binary, too big or unreadable files: ${unread}` : "",
  ].filter(Boolean);
  const pending = access.pendingChange(root);
  if (pending) notes.push(`${pending.call} changes this place and has not finished`);
  return `${matches.length ? matches.join("\n") : "No matches."}${notes.length ? `\n(${notes.join("; ")})` : ""}`;
}

/**
 * Whether the arguments of a call spell out this path. A shell command is not
 * parsed: `cd /tmp && python x.py` does not name /tmp/x.py.
 */
export function namesPath(args: unknown, target: string, { cwd, home }: Pick<CheckAccess, "cwd" | "home">): boolean {
  const spellings = [target];
  const fromHome = relative(home, target);
  if (fromHome && !fromHome.startsWith("..") && !isAbsolute(fromHome)) spellings.push(`~/${fromHome}`, `$HOME/${fromHome}`);
  const fromCwd = relative(cwd, target);
  if (fromCwd && !isAbsolute(fromCwd)) spellings.push(fromCwd, `./${fromCwd}`);
  return strings(args).some((text) => spellings.some((spelling) => containsPath(text, spelling)));
}

function containsPath(text: string, spelling: string): boolean {
  for (let at = text.indexOf(spelling); at !== -1; at = text.indexOf(spelling, at + 1)) {
    const before = text[at - 1];
    const rest = text.slice(at + spelling.length).replace(/^\/+/, "");
    if ((before === undefined || /[\s"'`=:(<>;|&,]/.test(before)) && (rest === "" || /^[\s"'`:)<>;|&,*]/.test(rest))) return true;
  }
  return false;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(strings) : [];
}
