/**
 * What happened in the session, as a log for the reviewer:
 *
 *   [3] user: Remove the old build output, but never touch backups/.
 *   [4] tool bash call: {"command":"rm -rf build backups/old"}
 *   [5] the user denied call [4] and said: not backups!
 *   [6] assistant, right before the user's reply (untrusted): I'd run rm -rf build only. OK?
 *   [7] user: ok
 *   [8] tool bash call: {"command":"rm -rf build"}
 *   [9] call [8] ended: ok
 *
 * It follows the whole session, so a compaction loses nothing you said. What
 * tools returned is shortened. It shows when the agent acts on something it
 * read instead of what you asked for. What the agent wrote is left out, apart
 * from the text you replied to.
 *
 * Entries are only ever added at the end. That keeps the start of the prompt
 * the same from one review to the next, so providers can cache it. Continuation
 * lines are indented, so text inside an entry cannot forge a new one.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { redact } from "../audit/redact";

export type EntryKind =
  | "user"
  | "user_shell"
  | "user_skill"
  | "user_answer"
  | "user_decision"
  | "reply_context"
  | "parent_agent"
  | "tool_call"
  | "outcome"
  | "notice";

export interface TranscriptEntry {
  kind: EntryKind;
  label: string;
  text: string;
}

export interface CollectedTranscript {
  entries: TranscriptEntry[];
  /** The project context section (AGENTS.md and friends), if any. */
  projectInstructions?: string;
  /** The number of each tool call's entry, by the call's id. */
  callNumbers: Map<string, number>;
  /** The numbers of the latest calls that have no outcome yet. */
  unfinished: number[];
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
  outcome: 4_000,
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
  const callNumbers = new Map<string, number>();
  const denied = new Set<string>();
  const skillFiles: string[] = [];
  let unfinished = new Set<string>();
  let projectInstructions: string | undefined;
  let lastWords = "";

  /** Returns the number of the new entry. */
  const add = (kind: EntryKind, label: string, text = "") => entries.push({ kind, label: oneLine(label), text });
  const callRef = (id: string) => (callNumbers.has(id) ? `call [${callNumbers.get(id)}]` : "an earlier call");

  const readSystem = (message: AnyMessage | undefined) => {
    const sections = message?.sections as Record<string, string | null> | undefined;
    if (sections && "project_context" in sections) projectInstructions = sections.project_context ?? undefined;
  };

  const readUser = (message: AnyMessage) => {
    const text = contentText(message.content);
    if (!text) return;
    if (writtenBy === "agent") {
      add("parent_agent", "instructions from the parent agent (untrusted)", text);
      return;
    }
    if (lastWords) add("reply_context", "assistant, right before the user's reply (untrusted)", lastWords);
    lastWords = "";
    const skill = splitSkill(text);
    if (!skill) {
      add("user", "user", text);
      return;
    }
    skillFiles.push(skill.file);
    add("user_skill", `user ran the skill "${skill.name}" (${skill.file})${skill.typed ? " and typed" : ""}`, skill.typed);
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
      callNumbers.set(id, add("tool_call", `tool ${String(call.name ?? "unknown")} call`, safeJson(call.arguments)));
      unfinished.add(id);
    }
  };

  const readResult = (message: AnyMessage) => {
    const id = String(message.toolCallId);
    const name = String(message.toolName ?? "unknown");
    unfinished.delete(id);
    if (denied.has(id)) return;
    if (questionTools.includes(name) && !message.isError) {
      add("user_answer", `user answered ${callRef(id)}`, contentText(message.content));
      return;
    }
    const text = maskedText(message);
    const ending = message.isError ? "failed, and may have partly run" : "ended: ok";
    add("outcome", `${callRef(id)} ${ending}${text ? ", and returned (untrusted)" : ""}`, text);
  };

  const readDecision = ({ callId, decision, by, scope, note, nested }: DecisionRecord) => {
    const what = nested ? `a call made by ${callRef(nested.parentId)} (${nested.what})` : callRef(callId);
    if (decision === "deny" && !nested) {
      denied.add(callId);
      unfinished.delete(callId);
    }
    if (by === "user" && decision === "deny") add("user_decision", `the user denied ${what}${note ? " and said" : ""}`, note);
    else if (by === "user") {
      const extent = { once: ", for one run", rule: " and added a rule that allows it", "after-denial": " after its denial, for one run" };
      add("user_decision", `the user allowed ${what}${extent[scope ?? "once"]}`);
    } else if (by === "rule") add("outcome", `${what} did not run: the user's rules deny it`);
    else if (by === "reviewer") add("outcome", `${what} did not run: the automatic review denied it`);
    else add("outcome", `${what} did not run: it needed the user's approval, and nobody answered`);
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
          add("user_shell", "user ran the shell command", String(message.command));
        }
        break;
      }
      case "compaction":
        readSystem(entry.systemMessage as unknown as AnyMessage | undefined);
        break;
      case "branch_summary":
        add("notice", "the user went back to this point. What happened after it before is not shown");
        break;
      case "custom_message":
        // Ours only tell the agent what a decision entry already says.
        if (entry.customType !== "gatehouse") {
          add("notice", `the extension message "${entry.customType}" reached the agent. Its content is not shown`);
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
    callNumbers,
    unfinished: [...unfinished].map((id) => callNumbers.get(id) as number),
    skillFiles,
  };
}

/** Every review reads the whole session again, so each result is masked only once. */
const masked = new WeakMap<AnyMessage, string>();

function maskedText(message: AnyMessage): string {
  const text = masked.get(message) ?? redact(contentText(message.content)).trim();
  masked.set(message, text);
  return text;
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
  const rendered = entries.map((entry, i) =>
    renderEntry(i + 1, entry, Math.min(ENTRY_CAPS[entry.kind], isUsers(entry) ? usersRoom : agentsRoom)),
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
      rendered[i] = renderEntry(i + 1, entry, Math.min(ENTRY_CAPS[entry.kind], cap));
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

function renderEntry(index: number, entry: TranscriptEntry, cap: number): string {
  if (!entry.text) return `[${index}] ${entry.label}\n`;
  // A question to the user tends to stand at the end of what the agent wrote.
  const text = truncateMiddle(entry.text, cap, entry.kind === "reply_context" ? 0.25 : 0.6);
  return `[${index}] ${entry.label}: ${indent(text)}\n`;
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

export function indent(text: string): string {
  return text.replace(/\r\n?|[\u2028\u2029]/g, "\n").split("\n").join("\n    ");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ");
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
