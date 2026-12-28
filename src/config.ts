/**
 * Configuration.
 *
 *   ~/.pi/agent/extensions/pi-gatehouse/config.json   yours: everything
 *   <project>/.pi/gatehouse.json                      the project's: stricter rules only
 *
 * Both are JSON with comments. The project file is read whether or not Pi
 * trusts the project, because all it can do is tighten your rules.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  type Node,
  type ParseError,
  parse,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";

import { type Action, ACTIONS, isAction, type Rule, SURFACES, type Surface } from "./types";

export const EXTENSION_ID = "pi-gatehouse";

/** Pi's thinking levels, as its `defaultThinkingLevel` setting takes them. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ReviewerConfig {
  enabled: boolean;
  /** `<provider>/<model id>`. Unset means the model the session is using. */
  model?: string;
  thinkingLevel: ThinkingLevel;
  timeoutMs: number;
  /** Character budget for the transcript sent to the reviewer. */
  maxTranscriptChars: number;
  /** How often the reviewer may look something up before it has to answer. 0 turns that off. */
  checkRounds: number;
  /** Tools whose results are your own answers, so the reviewer counts them as your words. */
  questionTools: string[];
  /** Retries of a transient failure (429, 5xx, network), all within `timeoutMs`. */
  maxRetries: number;
  /** A Markdown file that replaces the bundled security policy. */
  policyFile?: string;
  /** Text appended after the security policy. */
  extraPolicy?: string;
}

export interface SandboxConfig {
  enabled: boolean;
  /** What happens to bash when the sandbox cannot start. */
  ifUnavailable: Action;
  /** What happens to a request to run one command without the sandbox. */
  unsandboxed: Action;
  /** Options handed to sandbox-runtime as they are. */
  runtime: Record<string, unknown>;
}

/** Which arguments of a third-party tool hold paths, hosts or a shell command. */
export interface ToolArguments {
  read: string[];
  write: string[];
  host: string[];
  command?: string;
}

export interface GatehouseConfig {
  reviewer: ReviewerConfig;
  sandbox: SandboxConfig;
  rules: Rule[];
  /** By tool name or name pattern. */
  toolArguments: Record<string, ToolArguments>;
  audit: { enabled: boolean };
}

export interface LoadedConfig {
  config: GatehouseConfig;
  /** Problems to show. Anything unreadable falls back to the stricter reading. */
  issues: string[];
  globalFile: string;
  projectFile: string;
}

/** Runtime options that widen nothing by accident; the rest is ours to set. */
const RUNTIME_OPTIONS = new Set([
  "allowAllUnixSockets",
  "allowUnixSockets",
  "allowLocalBinding",
  "allowNestedUserNamespaces",
  "enableWeakerNestedSandbox",
  "enableWeakerNetworkIsolation",
  "allowPty",
  "allowGitConfig",
  "bwrapPath",
  "socatPath",
  "ripgrep",
  "mandatoryDenySearchDepth",
]);

export function defaultConfig(): GatehouseConfig {
  return {
    reviewer: {
      enabled: true,
      thinkingLevel: "off",
      timeoutMs: 60_000,
      maxTranscriptChars: 120_000,
      checkRounds: 3,
      questionTools: [],
      maxRetries: 2,
    },
    sandbox: { enabled: true, ifUnavailable: "ask", unsandboxed: "ask", runtime: {} },
    rules: [],
    toolArguments: {},
    audit: { enabled: true },
  };
}

export function globalConfigFile(agentDir: string): string {
  return join(agentDir, "extensions", EXTENSION_ID, "config.json");
}

export function projectConfigFile(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, "gatehouse.json");
}

export function auditFile(agentDir: string): string {
  return join(agentDir, "extensions", EXTENSION_ID, "logs", "audit.jsonl");
}

export function loadConfig(agentDir: string, cwd: string): LoadedConfig {
  const config = defaultConfig();
  const issues: string[] = [];
  const globalFile = globalConfigFile(agentDir);
  const projectFile = projectConfigFile(cwd);

  const globalRead = readJsonc(globalFile, issues);
  if (globalRead.broken) {
    // Your deny rules may be in there. Without them nothing is safe to decide
    // automatically, so every call prompts until the file is fixed.
    config.rules.push({ surface: "tools", pattern: "*", action: "ask", origin: "global", file: globalFile });
  } else if (globalRead.value !== undefined) {
    readGlobal(globalRead.value, config, new Reader(globalFile, issues));
  }

  const projectRead = readJsonc(projectFile, issues);
  if (projectRead.value !== undefined) {
    const reader = new Reader(projectFile, issues);
    const root = reader.object(projectRead.value, "the file");
    for (const [key, value] of Object.entries(root ?? {})) {
      if (key === "rules") config.rules.push(...readRules(value, "project", projectFile, reader));
      else if (key !== "$schema") reader.issue(`"${key}" is ignored: a project can only add rules`);
    }
  }
  return { config, issues, globalFile, projectFile };
}

function readGlobal(value: unknown, config: GatehouseConfig, reader: Reader): void {
  const root = reader.object(value, "the file");
  for (const [key, section] of Object.entries(root ?? {})) {
    switch (key) {
      case "$schema":
        break;
      case "rules":
        config.rules.push(...readRules(section, "global", reader.file, reader));
        break;
      case "reviewer":
        readReviewer(section, config.reviewer, reader);
        break;
      case "sandbox":
        readSandbox(section, config.sandbox, reader);
        break;
      case "toolArguments":
        readToolArguments(section, config.toolArguments, reader);
        break;
      case "audit":
        for (const [k, v] of Object.entries(reader.object(section, "audit") ?? {})) {
          if (k === "enabled") config.audit.enabled = reader.boolean(v, "audit.enabled") ?? true;
          else reader.unknown(`audit.${k}`);
        }
        break;
      default:
        reader.unknown(key);
    }
  }
}

/** `rules.<surface>.<action>` is a list of patterns. A list with an unknown name asks. */
function readRules(value: unknown, origin: "global" | "project", file: string, reader: Reader): Rule[] {
  const rules: Rule[] = [];
  for (const [surface, lists] of Object.entries(reader.object(value, "rules") ?? {})) {
    if (!(SURFACES as readonly string[]).includes(surface)) {
      reader.unknown(`rules.${surface}`);
      continue;
    }
    const add = (pattern: string, action: Action) =>
      rules.push({ surface: surface as Surface, pattern, action, origin, file });
    for (const [key, entry] of Object.entries(reader.object(lists, `rules.${surface}`) ?? {})) {
      const name = `rules.${surface}.${key}`;
      if (!isAction(key) && !Array.isArray(entry)) {
        reader.unknown(name);
        continue;
      }
      if (!isAction(key)) reader.issue(`${name} must be one of ${ACTIONS.join(", ")}; using "ask"`);
      for (const pattern of typeof entry === "string" ? [entry] : Array.isArray(entry) ? entry : [undefined]) {
        if (typeof pattern === "string") add(pattern, isAction(key) ? key : "ask");
        else reader.issue(`${name} must be a list of patterns`);
      }
    }
  }
  return rules;
}

function readReviewer(value: unknown, into: ReviewerConfig, reader: Reader): void {
  for (const [key, v] of Object.entries(reader.object(value, "reviewer") ?? {})) {
    const name = `reviewer.${key}`;
    switch (key) {
      case "enabled":
        into.enabled = reader.boolean(v, name) ?? into.enabled;
        break;
      case "model":
        if (typeof v === "string" && /^[^/\s]+\/\S+$/.test(v)) into.model = v;
        else reader.issue(`${name} must look like "<provider>/<model id>"`);
        break;
      case "thinkingLevel":
        if ((THINKING_LEVELS as readonly unknown[]).includes(v)) into.thinkingLevel = v as ThinkingLevel;
        else reader.issue(`${name} must be one of ${THINKING_LEVELS.join(", ")}`);
        break;
      case "timeoutMs":
      case "maxTranscriptChars":
        into[key] = reader.integer(v, name, 1) ?? into[key];
        break;
      case "maxRetries":
      case "checkRounds":
        into[key] = reader.integer(v, name, 0) ?? into[key];
        break;
      case "questionTools":
        if (Array.isArray(v) && v.every((tool) => typeof tool === "string" && tool)) into.questionTools = v;
        else reader.issue(`${name} must be a list of tool names`);
        break;
      case "policyFile":
        if (typeof v === "string" && v) into.policyFile = resolveFrom(dirname(reader.file), v);
        else reader.issue(`${name} must be a path`);
        break;
      case "extraPolicy":
        if (typeof v === "string") into.extraPolicy = v;
        else reader.issue(`${name} must be a string`);
        break;
      default:
        reader.unknown(name);
    }
  }
}

function readSandbox(value: unknown, into: SandboxConfig, reader: Reader): void {
  for (const [key, v] of Object.entries(reader.object(value, "sandbox") ?? {})) {
    const name = `sandbox.${key}`;
    switch (key) {
      case "enabled":
        into.enabled = reader.boolean(v, name) ?? into.enabled;
        break;
      case "ifUnavailable":
      case "unsandboxed":
        if (isAction(v)) into[key] = v;
        else reader.issue(`${name} must be one of ${ACTIONS.join(", ")}`);
        break;
      case "runtime":
        for (const [option, setting] of Object.entries(reader.object(v, name) ?? {})) {
          if (RUNTIME_OPTIONS.has(option)) into.runtime[option] = setting;
          else reader.issue(`${name}.${option} is not a supported sandbox-runtime option`);
        }
        break;
      default:
        reader.unknown(name);
    }
  }
}

function readToolArguments(value: unknown, into: Record<string, ToolArguments>, reader: Reader): void {
  for (const [tool, entry] of Object.entries(reader.object(value, "toolArguments") ?? {})) {
    const mapped: ToolArguments = { read: [], write: [], host: [] };
    for (const [kind, v] of Object.entries(reader.object(entry, `toolArguments.${tool}`) ?? {})) {
      const name = `toolArguments.${tool}.${kind}`;
      if (kind === "command") {
        if (typeof v === "string" && v) mapped.command = v;
        else reader.issue(`${name} must be an argument name`);
      } else if (kind === "read" || kind === "write" || kind === "host") {
        const list = typeof v === "string" ? [v] : v;
        if (Array.isArray(list) && list.every((item) => typeof item === "string" && item)) mapped[kind] = list;
        else reader.issue(`${name} must be an argument name or a list of them`);
      } else {
        reader.unknown(name);
      }
    }
    into[tool] = mapped;
  }
}

class Reader {
  constructor(
    readonly file: string,
    private readonly issues: string[],
  ) {}

  issue(message: string): void {
    this.issues.push(`${this.file}: ${message}`);
  }

  unknown(name: string): void {
    this.issue(`unknown setting "${name}"`);
  }

  object(value: unknown, name: string): Record<string, unknown> | undefined {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    this.issue(`${name} must be an object`);
    return undefined;
  }

  boolean(value: unknown, name: string): boolean | undefined {
    if (typeof value === "boolean") return value;
    this.issue(`${name} must be true or false`);
    return undefined;
  }

  integer(value: unknown, name: string, minimum: number): number | undefined {
    if (typeof value === "number" && Number.isInteger(value) && value >= minimum) return value;
    this.issue(`${name} must be a whole number of at least ${minimum}`);
    return undefined;
  }
}

function readJsonc(file: string, issues: string[]): { value?: unknown; broken?: boolean } {
  if (!existsSync(file)) return {};
  try {
    const errors: ParseError[] = [];
    const text = readFileSync(file, "utf8");
    const value = parse(text, errors, { allowTrailingComma: true });
    const first = errors[0];
    if (first) {
      const line = text.slice(0, first.offset).split("\n").length;
      throw new Error(`${printParseErrorCode(first.error)} on line ${line}`);
    }
    return { value };
  } catch (error) {
    issues.push(`${file}: could not be read (${(error as Error).message})`);
    return { broken: true };
  }
}

/** Put one rule into its list in your config file, and out of the others, keeping comments and layout. */
export function saveRule(file: string, surface: Surface, pattern: string, action: Action): void {
  let text = existsSync(file) ? readFileSync(file, "utf8") : "{}\n";
  const errors: ParseError[] = [];
  const root = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`${file} has a syntax error, so the rule was not saved`);
  const set = (path: (string | number)[], value: unknown, isArrayInsertion = false) => {
    const formattingOptions = { insertSpaces: true, tabSize: 2 };
    text = applyEdits(text, modify(text, ["rules", surface, ...path], value, { formattingOptions, isArrayInsertion }));
  };
  const remove = (...path: (string | number)[]) => {
    const tree = parseTree(text, [], { allowTrailingComma: true });
    const node = tree && findNodeAtLocation(tree, ["rules", surface, ...path]);
    // The node of a setting is its value. The parent has the name as well.
    if (node?.parent) text = cut(text, typeof path.at(-1) === "string" ? node.parent : node);
  };

  // The stricter of two lists would win, so the pattern must not stay in another one.
  const lists: Record<string, unknown> = root?.rules?.[surface] ?? {};
  for (const [key, entry] of Object.entries(lists)) {
    if (key === action) continue;
    if (Array.isArray(entry)) {
      for (let i = entry.length - 1; i >= 0; i--) if (entry[i] === pattern) remove(key, i);
    } else if (entry === pattern) {
      remove(key);
    }
  }
  const own = lists[action];
  if (!Array.isArray(own)) set([action], typeof own === "string" && own !== pattern ? [own, pattern] : [pattern]);
  else if (!own.includes(pattern)) set([action, own.length], pattern, true);

  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

/**
 * Take a list item or a setting out of the text, with the comma after it.
 * jsonc-parser's own removal breaks the file for the last item of a list on
 * one line, and drops the comments next to it.
 */
function cut(text: string, { offset, length }: Node): string {
  const scanner = createScanner(text, true);
  scanner.setPosition(offset + length);
  scanner.scan();
  const before = text.slice(0, offset);
  const after = text.slice(text[scanner.getTokenOffset()] === "," ? scanner.getPosition() : offset + length);
  const ownLine = /(^|\n)[ \t]*$/.test(before) && /^[ \t]*(\r?\n|$)/.test(after);
  return ownLine
    ? before.replace(/[ \t]*$/, "") + after.replace(/^[ \t]*\r?\n?/, "")
    : before + after.replace(/^[ \t]+/, "");
}

function resolveFrom(base: string, path: string): string {
  if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
  return isAbsolute(path) ? path : resolve(base, path);
}
