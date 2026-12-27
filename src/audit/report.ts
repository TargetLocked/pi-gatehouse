/**
 * Read the audit log back: what was denied, by whom, and which config changes
 * would have settled it.
 */

import { homedir } from "node:os";
import { dirname } from "node:path";

import type { RuleOffer } from "../approval/queue";
import { oneLine } from "../approval/text";
import { withoutPort } from "../sandbox/blocks";
import type { Action, DecisionSource, Surface } from "../types";
import type { AuditRecord, CallRecord, SandboxRecord } from "./log";

export interface Suggestion {
  offer: RuleOffer;
  action: Action;
  why: string;
}

const HEADINGS: [DecisionSource, string][] = [
  ["rule", "Denied by a rule"],
  ["auto", "Denied by the reviewer"],
  ["manual", "Denied by you"],
  ["unanswered", "Nobody answered"],
  ["sandbox", "Blocked by the sandbox"],
];
const SHOWN = 5;
/** Prompts in a row on which you did what the reviewer said, before `auto` is suggested. */
export const FOLLOWED_IN_A_ROW = 20;

export function denialReport(records: readonly AuditRecord[]): string {
  const calls = records.filter((record): record is CallRecord => record.type === "call");
  const blocked = records.filter((record): record is SandboxRecord => record.type === "sandbox");
  const denied = calls.filter(({ decision }) => decision === "deny");
  const lines = [
    `${calls.length} calls decided: ${calls.length - denied.length} allowed, ${denied.length} denied. The sandbox blocked something in ${blocked.length} commands.`,
  ];
  for (const [source, heading] of HEADINGS) {
    const items =
      source === "sandbox"
        ? count(blocked.flatMap(({ blocks }) => blocks.map((b) => `${describeKind(b.kind)} ${b.value}`)))
        : count(
            denied
              .filter((record) => record.source === source)
              .map((r) => `${r.tool}: ${oneLine(r.target, 70)}${r.reason ? ` (${oneLine(r.reason, 110)})` : ""}`),
          );
    if (!items.length) continue;
    const total = items.reduce((sum, [, times]) => sum + times, 0);
    lines.push("", `${heading}: ${total}`);
    for (const [text, times] of items.slice(0, SHOWN)) lines.push(`  ${times > 1 ? `${times}× ` : ""}${text}`);
    if (items.length > SHOWN) lines.push(`  and ${items.length - SHOWN} more`);
  }
  return lines.join("\n");
}

export function suggestChanges(records: readonly AuditRecord[], home = homedir()): Suggestion[] {
  return [...sandboxSuggestions(records, home), ...promptSuggestions(records)];
}

/** Places commands were kept from only because no rule allows them. */
function sandboxSuggestions(records: readonly AuditRecord[], home: string): Suggestion[] {
  const hosts = new Map<string, number>();
  const folders = new Map<string, Set<string>>();
  const times = new Map<string, number>();
  for (const record of records) {
    if (record.type !== "sandbox") continue;
    for (const { kind, value, byRule, fixed } of record.blocks) {
      if (byRule || fixed) continue;
      if (kind === "host") hosts.set(withoutPort(value), (hosts.get(withoutPort(value)) ?? 0) + 1);
      if (kind === "write") {
        const group = groupOf(value, home);
        const paths = folders.get(group) ?? new Set<string>();
        folders.set(group, paths.add(value));
        times.set(group, (times.get(group) ?? 0) + 1);
      }
    }
  }
  const suggestions = [...hosts].map(([host, n]) => ({
    offer: { surface: "hosts" as Surface, pattern: host },
    action: "allow" as Action,
    why: `commands were kept from it ${plural(n)}`,
    n,
  }));
  for (const [group, paths] of folders) {
    const n = times.get(group) ?? 0;
    suggestions.push({
      offer: { surface: "write", pattern: commonFolder([...paths], group) },
      action: "allow",
      why: `commands were kept from writing there ${plural(n)}`,
      n,
    });
  }
  return suggestions.sort((a, b) => b.n - a.n).map(({ n: _, ...suggestion }) => suggestion);
}

/** `ask` rules on which you always did what the reviewer advised. */
function promptSuggestions(records: readonly AuditRecord[]): Suggestion[] {
  const streaks = new Map<string, { offer: RuleOffer; followed: number }>();
  for (const record of records) {
    if (record.type !== "call" || record.reused || record.manual?.followedAdvice === undefined) continue;
    for (const { surface, pattern, action, origin } of record.rules ?? []) {
      if (action !== "ask" || origin !== "global") continue;
      const key = `${surface} ${pattern}`;
      const streak = streaks.get(key) ?? { offer: { surface: surface as Surface, pattern }, followed: 0 };
      streak.followed = record.manual.followedAdvice ? streak.followed + 1 : 0;
      streaks.set(key, streak);
    }
  }
  return [...streaks.values()]
    .filter(({ followed }) => followed >= FOLLOWED_IN_A_ROW)
    .map(({ offer, followed }) => ({
      offer,
      action: "auto" as Action,
      why: `you did what the reviewer advised the last ${followed} times`,
    }));
}

/** The folder that a program calls its own: `~/.npm`, `~/.cache/uv`, or the place itself. */
function groupOf(path: string, home: string): string {
  if (!path.startsWith(`${home}/`)) return dirname(path);
  const [first = "", second] = path.slice(home.length + 1).split("/");
  const shared = [".cache", ".config", ".local", "Library"].includes(first);
  return shared && second ? `${home}/${first}/${second}` : `${home}/${first}`;
}

function commonFolder(paths: string[], group: string): string {
  const only = paths.length === 1 ? paths[0] : undefined;
  return only ?? `${group}/`;
}

function count(items: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

function describeKind(kind: "host" | "write" | "read"): string {
  return kind === "host" ? "host" : kind === "write" ? "writing" : "reading";
}

function plural(n: number): string {
  return n === 1 ? "once" : `${n} times`;
}
