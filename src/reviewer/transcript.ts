/**
 * What happened in the session, as a log for the reviewer:
 *
 *   <user id="3">Remove the old build output, but never touch backups/.</user>
 *   <call id="4" tool="bash">{"command":"rm -rf build backups/old"}</call>
 *   <user id="5" denied="4">not backups!</user>
 *   <assistant id="6">I'd run rm -rf build only. OK?</assistant>
 *   <user id="7">ok</user>
 *   <call id="8" tool="bash">{"command":"rm -rf build"}</call>
 *   <result id="9" call="8">removed</result>
 *
 * It follows the whole session, so a compaction loses nothing you said. What
 * tools returned is shortened. It shows when the agent acts on something it
 * read instead of what you asked for. What the agent wrote is left out, apart
 * from the text you replied to.
 *
 * Entries are only ever added at the end. That keeps the start of the prompt
 * the same from one review to the next, so providers can cache it. Text inside
 * an entry cannot forge a new one, see `content`.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type EntryKind =
  | "user"
  | "user_shell"
  | "user_skill"
  | "user_answer"
  | "user_decision"
  | "reply_context"
  | "parent_agent"
  | "tool_call"
  | "result"
  | "blocked"
  | "notice";

export interface TranscriptEntry {
  id: string;
  kind: EntryKind;
  /** `true` stands for an attribute without a value. */
  attributes: Record<string, string | boolean | undefined>;
  text: string;
}

const TAGS: Record<EntryKind, string> = {
  user: "user",
  user_shell: "user",
  user_skill: "user",
  user_answer: "user",
  user_decision: "user",
  reply_context: "assistant",
  parent_agent: "parent_agent",
  tool_call: "call",
  result: "result",
  blocked: "blocked",
  notice: "notice",
};

export interface CollectedTranscript {
  entries: TranscriptEntry[];
  /** The project context section (AGENTS.md and friends), if any. */
  projectInstructions?: string;
  /** The id of each tool call's entry, by Pi's id for the call. */
  callEntries: Map<string, string>;
  /** The entries of the latest calls that have no outcome yet. */
  unfinished: string[];
  /** The files of the skills the user ran. */
  skillFiles: string[];
}

/** Session entries that record what was decided about a call, for later reviews. The agent never sees them. */
export const DECISION_ENTRY = "gatehouse-decision";

export interface DecisionRecord {
  callId: string;
  decision: "allow" | "deny";
  by: "rule" | "reviewer" | "user" | "nobody";
  /** Whether the user allowed this one run, added a rule, or approved the call after its denial. */
  scope?: "once" | "rule" | "after-denial";
  note?: string;
  /** For a call that another call made, which has no entry of its own. */
  nested?: { parentId: string; what: string };
}

/**
 * Per-entry character caps, before the overall budget applies. Codex counts
 * tokens as four bytes: 1,000 for a call or a result, 5,000 for a message.
 */
const ENTRY_CAPS: Record<EntryKind, number> = {
  user: 20_000,
  user_shell: 2_000,
  user_skill: 20_000,
  user_answer: 20_000,
  user_decision: 2_000,
  reply_context: 2_000,
  parent_agent: 20_000,
  tool_call: 4_000,
  result: 4_000,
  blocked: 500,
  notice: 500,
};

/** Tried in turn when the user's part is over its budget. The longest entries are mostly pastes, so they shrink first. */
const SHORTER_CAPS = [8_000, 4_000, 2_000, 1_000, 500, 250];
const PROJECT_INSTRUCTIONS_CAP = 20_000;
const ENTRIES_PER_CHUNK = 4;
/** The part of the budget for what the user said, as in Codex. */
const USERS_SHARE = 2 / 3;

type AnyMessage = { role?: unknown } & Record<string, unknown>;

export interface CollectOptions {
  /**
   * In a subagent the "user" messages were written by the agent that started
   * it. They are labelled as such and carry no authorization.
   */
  writtenBy?: "user" | "agent";
  /** Tools whose results are the user's own answers. */
  questionTools?: readonly string[];
}

/** Read the entries of one session path, oldest first. */
export function collectTranscript(path: readonly SessionEntry[], options: CollectOptions = {}): CollectedTranscript {
  const { writtenBy = "user", questionTools = [] } = options;
  const entries: TranscriptEntry[] = [];
  const callEntries = new Map<string, string>();
  const denied = new Set<string>();
  const skillFiles: string[] = [];
  let unfinished = new Set<string>();
  let projectInstructions: string | undefined;
  let lastWords = "";

  /** Returns the id of the new entry. A subagent's are told apart from those of the main session. */
  const add = (kind: EntryKind, attributes: TranscriptEntry["attributes"] = {}, text = "") => {
    const id = `${writtenBy === "agent" ? "s" : ""}${entries.length + 1}`;
    entries.push({ id, kind, attributes, text });
    return id;
  };
  const entryOf = (callId: string) => callEntries.get(callId) ?? "unknown";

  const readSystem = (message: AnyMessage | undefined) => {
    const sections = message?.sections as Record<string, string | null> | undefined;
    if (sections && "project_context" in sections) projectInstructions = sections.project_context ?? undefined;
  };

  const readUser = (message: AnyMessage) => {
    const text = contentText(message.content);
    if (!text) return;
    if (writtenBy === "agent") {
      add("parent_agent", {}, text);
      return;
    }
    if (lastWords) add("reply_context", {}, lastWords);
    lastWords = "";
    const skill = splitSkill(text);
    if (!skill) {
      add("user", {}, text);
      return;
    }
    skillFiles.push(skill.file);
    add("user_skill", { skill: skill.name, file: skill.file }, skill.typed);
  };

  const readAssistant = (message: AnyMessage) => {
    const parts = (Array.isArray(message.content) ? message.content : []) as any[];
    const text = parts
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("");
    if (text.trim()) lastWords = text;
    const calls = parts.filter((part) => part?.type === "toolCall");
    if (calls.length) unfinished = new Set();
    for (const call of calls) {
      const id = String(call.id);
      callEntries.set(id, add("tool_call", { tool: String(call.name ?? "unknown") }, safeJson(withoutNulls(call.arguments))));
      unfinished.add(id);
    }
  };

  const readResult = (message: AnyMessage) => {
    const id = String(message.toolCallId);
    const name = String(message.toolName ?? "unknown");
    unfinished.delete(id);
    if (denied.has(id)) return;
    if (questionTools.includes(name) && !message.isError) {
      add("user_answer", { answered: entryOf(id) }, contentText(message.content));
      return;
    }
    add("result", { call: entryOf(id), failed: Boolean(message.isError) }, contentText(message.content).trim());
  };

  const readDecision = ({ callId, decision, by, scope, note, nested }: DecisionRecord) => {
    // A call that another call made has no entry of its own.
    const call = entryOf(nested?.parentId ?? callId);
    const made = nested && { nested: nested.what };
    if (decision === "deny" && !nested) {
      denied.add(callId);
      unfinished.delete(callId);
    }
    if (by === "user" && decision === "deny") add("user_decision", { denied: call, ...made }, note);
    else if (by === "user") add("user_decision", { allowed: call, scope: scope === "rule" ? "rule" : "once", ...made });
    else add("blocked", { call, by: by === "nobody" ? "no answer" : by, ...made });
  };

  for (const entry of path) {
    switch (entry.type) {
      case "message": {
        const message = entry.message as unknown as AnyMessage;
        if (message.role === "system") readSystem(message);
        else if (message.role === "user") readUser(message);
        else if (message.role === "assistant") readAssistant(message);
        else if (message.role === "toolResult") readResult(message);
        else if (message.role === "bashExecution" && !message.excludeFromContext) {
          add("user_shell", { shell: true }, String(message.command));
        }
        break;
      }
      case "compaction":
        readSystem(entry.systemMessage as unknown as AnyMessage | undefined);
        break;
      case "branch_summary":
        add("notice", {}, "The user went back to this point. What happened after it before is not shown.");
        break;
      case "custom_message":
        // Ours only tell the agent what a decision entry already says.
        if (entry.customType !== "gatehouse") {
          add("notice", {}, `The extension message "${entry.customType}" reached the agent. Its content is not shown.`);
        }
        break;
      case "custom":
        if (entry.customType === DECISION_ENTRY && entry.data) readDecision(entry.data as DecisionRecord);
        break;
    }
  }

  return {
    entries,
    projectInstructions: projectInstructions === undefined ? undefined : truncateMiddle(projectInstructions, PROJECT_INSTRUCTIONS_CAP),
    callEntries,
    unfinished: [...unfinished].map(entryOf),
    skillFiles,
  };
}

/**
 * Pi puts the text of a skill into the message that runs it. Only what follows
 * the skill was typed by the user. The skill ends at the last closing tag: one
 * inside its text must not turn the rest of it into the user's words.
 */
function splitSkill(text: string): { name: string; file: string; typed: string } | undefined {
  const start = /^<skill name="([^"]+)" location="([^"]+)">\n/.exec(text);
  const end = text.lastIndexOf("\n</skill>");
  if (!start || end === -1) return undefined;
  return { name: start[1] as string, file: start[2] as string, typed: text.slice(end + "\n</skill>".length).trim() };
}

export interface TranscriptChunk {
  text: string;
  /** Later reviews of the session repeat this chunk as it is. */
  settled: boolean;
}

/**
 * Render the log within `budget` characters. Two thirds are for what the user
 * said and decided, where long entries are shortened before any is dropped.
 * The rest is for what the agent did, where the oldest entries go first.
 */
export function renderTranscript(entries: readonly TranscriptEntry[], budget: number): TranscriptChunk[] {
  if (entries.length === 0) return [{ text: "<no transcript entries />\n", settled: false }];
  const usersRoom = Math.floor(budget * USERS_SHARE);
  const agentsRoom = budget - usersRoom;
  const isUsers = ({ kind }: TranscriptEntry) => kind.startsWith("user") || kind === "reply_context" || kind === "parent_agent";
  const rendered = entries.map((entry) =>
    renderEntry(entry, Math.min(ENTRY_CAPS[entry.kind], isUsers(entry) ? usersRoom : agentsRoom)),
  );
  const all = entries.map((_, i) => i);
  const users = all.filter((i) => isUsers(entries[i] as TranscriptEntry));
  const agents = all.filter((i) => !isUsers(entries[i] as TranscriptEntry));
  const size = (list: number[]) => list.reduce((sum, i) => sum + (rendered[i] as string).length, 0);

  for (const cap of SHORTER_CAPS) {
    if (size(users) <= usersRoom) break;
    // The latest message is what the agent works on now, so it stays whole.
    for (const i of users.slice(0, -1)) {
      const entry = entries[i] as TranscriptEntry;
      rendered[i] = renderEntry(entry, Math.min(ENTRY_CAPS[entry.kind], cap));
    }
  }

  const dropped = new Set<number>();
  // The first message usually sets the task, so it goes last.
  for (const [list, room, share] of [
    [users.slice(1), usersRoom - size(users.slice(0, 1)), 1 / 4],
    [agents, agentsRoom, 1 / 2],
  ] as const) {
    const over = size(list) - room;
    if (over <= 0) continue;
    // Drop a good part at once. The start then stays the same for a while, and
    // providers can reuse it.
    const step = Math.max(1, Math.floor(room * share));
    const goal = Math.ceil(over / step) * step;
    let gone = 0;
    for (const i of list.slice(0, -1)) {
      if (gone >= goal) break;
      dropped.add(i);
      gone += (rendered[i] as string).length;
    }
  }

  const chunks: TranscriptChunk[] = [];
  let omitted = 0;
  for (let from = 0; from < entries.length; from += ENTRIES_PER_CHUNK) {
    const to = Math.min(from + ENTRIES_PER_CHUNK, entries.length);
    let text = "";
    for (let i = from; i < to; i++) {
      if (dropped.has(i)) {
        omitted++;
        continue;
      }
      if (omitted) text += `<truncated omitted_entries=${omitted} />\n`;
      omitted = 0;
      text += rendered[i];
    }
    if (text) chunks.push({ text, settled: to - from === ENTRIES_PER_CHUNK });
  }
  return chunks;
}

function renderEntry({ id, kind, attributes, text }: TranscriptEntry, cap: number): string {
  const tag = TAGS[kind];
  const listed = Object.entries<string | boolean | undefined>({ id, ...attributes })
    .filter(([, value]) => value !== undefined && value !== false)
    .map(([name, value]) => (value === true ? ` ${name}` : ` ${name}="${attribute(String(value))}"`))
    .join("");
  if (!text) return `<${tag}${listed} />\n`;
  // A question to the user tends to stand at the end of what the agent wrote.
  return `<${tag}${listed}>${content(tag, truncateMiddle(text, cap, kind === "reply_context" ? 0.25 : 0.6))}</${tag}>\n`;
}

const FORGED_TAG = new RegExp(`(?<=<)(?=(?:${[...new Set(Object.values(TAGS))].join("|")})(?![\\w-]|\\s*/?>))`, "gi");

/** Escaping with `&lt;` is not enough: models still take the text for the user's. */
const NOT_AN_ENTRY = "not_an_entry:";
const FORGED_MARKER = />>>(?=[ \t]*[A-Z ]{1,40} (?:START|END)\b)/g;

/**
 * Text cannot end its own entry, nor hold a tag like those of the entries, nor
 * a marker like those around the log. Tags with the same name but no attributes
 * are left as they are. The reviewer is told that they mean nothing without an id.
 */
function content(tag: string, text: string): string {
  return text
    .replace(FORGED_MARKER, "&gt;&gt;&gt;")
    .replace(FORGED_TAG, NOT_AN_ENTRY)
    .replace(new RegExp(`(?<=</)(?=${tag}(?![\\w-]))`, "gi"), NOT_AN_ENTRY);
}

function attribute(value: string): string {
  return value.replace(/\s+/g, " ").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

/** Some models fill in every optional argument with null. */
export function withoutNulls(args: unknown): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
}

/** Keep the head and tail of `text`, marking what was cut. */
export function truncateMiddle(text: string, cap: number, headShare = 0.6): string {
  if (text.length <= cap) return text;
  const keep = Math.max(0, cap - 40);
  const head = Math.ceil(keep * headShare);
  const tail = keep - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}<truncated omitted_chars=${omitted} />${tail > 0 ? text.slice(-tail) : ""}`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => {
      if (part?.type === "text" && typeof part.text === "string") return part.text;
      if (part?.type === "image") return "<image />";
      return "";
    })
    .join("");
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}
