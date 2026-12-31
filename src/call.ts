/**
 * What a tool call acts on: the paths, hosts and shell command in its
 * arguments. Pi's own tools are known; third-party ones are mapped with
 * `toolArguments` in the config.
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ToolArguments } from "./config";
import { coversSegment, matchesSegment } from "./rules/paths";
import { formatHost, type HostTarget, hostOfUrl } from "./rules/hosts";

export interface PathTarget {
  surface: "read" | "write";
  /** Absolute path. */
  path: string;
}

export interface CallShape {
  paths: PathTarget[];
  hosts: HostTarget[];
  shell?: {
    command: string;
    /** `bash`: our own tool. `mapped`: a third-party tool whose command we rewrite. */
    kind: "bash" | "mapped";
    /** The argument that holds the command. */
    argument: string;
  };
  /** The tool looks like it runs a shell command, but nothing says which argument. */
  suspectedShell?: string;
  /** Arguments that are mapped but could not be understood. */
  unreadable: string[];
}

/** Argument names that usually hold a shell command. */
const COMMAND_NAMES = new Set(["command", "cmd", "commands", "script", "shell_command", "shellcommand"]);

export interface ToolFacts {
  name: string;
  /** Shipped with Pi, so its behavior is known. */
  builtin: boolean;
  parameters?: unknown;
}

export function readCall(
  tool: ToolFacts,
  input: Record<string, unknown>,
  cwd: string,
  mappings: Record<string, ToolArguments>,
): CallShape {
  const shape: CallShape = { paths: [], hosts: [], unreadable: [] };
  const addPath = (surface: "read" | "write", value: unknown, mustExist = surface === "read") => {
    const paths = mustExist ? candidatePaths(String(value), cwd) : [resolveToolPath(String(value), cwd)];
    for (const path of paths) shape.paths.push({ surface, path });
  };

  switch (tool.name) {
    case "read":
      addPath("read", input.path);
      return shape;
    case "write":
      addPath("write", input.path);
      return shape;
    case "edit":
      addPath("read", input.path);
      addPath("write", input.path, true);
      return shape;
    case "grep":
    case "find":
    case "ls":
      addPath("read", input.path || ".");
      return shape;
    case "bash":
    case "powershell":
      shape.shell = { command: String(input.command ?? ""), kind: "bash", argument: "command" };
      return shape;
  }

  const mapping = findMapping(mappings, tool.name);
  if (mapping) {
    for (const surface of ["read", "write"] as const) {
      for (const argument of mapping[surface]) {
        for (const value of stringsAt(input, argument, shape.unreadable)) addPath(surface, value);
      }
    }
    for (const argument of mapping.host) {
      for (const value of stringsAt(input, argument, shape.unreadable)) {
        const host = hostOfUrl(value);
        if (host) shape.hosts.push(host);
        else shape.unreadable.push(argument);
      }
    }
    if (mapping.command) {
      const command = input[mapping.command];
      if (typeof command === "string") {
        shape.shell = { command, kind: "mapped", argument: mapping.command };
      } else if (command !== undefined) {
        shape.unreadable.push(mapping.command);
      }
    }
  } else if (!tool.builtin && !tool.name.startsWith("mcp__")) {
    shape.suspectedShell = commandArgument(tool.parameters);
  }
  return shape;
}

/** The most specific mapping whose name pattern matches the tool. */
export function findMapping(mappings: Record<string, ToolArguments>, name: string): ToolArguments | undefined {
  const matching = Object.keys(mappings).filter((pattern) => matchesSegment(pattern, name));
  const best = matching.find((pattern) => matching.every((other) => coversSegment(other, pattern))) ?? matching[0];
  return best === undefined ? undefined : mappings[best];
}

function commandArgument(parameters: unknown): string | undefined {
  const properties = (parameters as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties;
  return Object.entries(properties ?? {}).find(
    ([name, schema]) => COMMAND_NAMES.has(name.toLowerCase()) && (schema?.type === "string" || schema?.type === "array"),
  )?.[0];
}

/** The strings at `a.b.c`. A missing argument is fine; any other type is not. */
function stringsAt(input: Record<string, unknown>, argument: string, unreadable: string[]): string[] {
  let value: unknown = input;
  for (const key of argument.split(".")) {
    value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  }
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  if (list.every((item) => typeof item === "string")) return list as string[];
  unreadable.push(argument);
  return [];
}

/**
 * Where a path to something that exists can lead. When nothing has the name as
 * written, Pi's file tools try other spellings (Unicode spaces, macOS
 * screenshot names, accents, curly quotes), so each one that exists counts.
 */
function candidatePaths(value: string, cwd: string): string[] {
  const written = resolveToolPath(value, cwd);
  if (existsAt(written)) return [written];
  const others = spellings(value)
    .map((spelling) => resolveToolPath(spelling, cwd))
    .filter((path) => path !== written && existsAt(path));
  return [...new Set([written, ...others])];
}

/** Resolve a path the way Pi's tools do: `~`, `file://` URLs and relative paths. */
export function resolveToolPath(value: string, cwd: string): string {
  let path = value;
  if (path.startsWith("file://")) {
    try {
      path = fileURLToPath(path);
    } catch {
      // Not a usable URL; the tool will fail on it as well.
    }
  }
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function spellings(path: string): string[] {
  let plain = path;
  if (path.startsWith("file://")) {
    try {
      plain = fileURLToPath(path);
    } catch {
      return [];
    }
  }
  return [plain, plain.replace(UNICODE_SPACES, " ")].flatMap((form) => [
    form,
    form.replace(/ (AM|PM)\./gi, "\u202F$1."),
    form.normalize("NFD"),
    form.replace(/'/g, "\u2019"),
    form.normalize("NFD").replace(/'/g, "\u2019"),
  ]);
}

function existsAt(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** One line that says what a call acts on, for prompts and the log. */
export function describeTarget(tool: string, input: Record<string, unknown>, shape: CallShape): string {
  if (shape.shell) return shape.shell.command;
  const places = [...new Set([...shape.paths.map(({ path }) => path), ...shape.hosts.map(formatHost)])];
  if (tool === "grep" || tool === "find") return `${JSON.stringify(input.pattern ?? "")} in ${places.join(", ")}`;
  if (places.length) return places.join(", ");
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
}
