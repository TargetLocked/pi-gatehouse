import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { DECISION_ENTRY, type DecisionRecord } from "../../src/reviewer/transcript";
import type { Action, Rule, RuleOrigin, Surface } from "../../src/types";

export function rule(surface: Surface, pattern: string, action: Action, origin: RuleOrigin = "global"): Rule {
  return { surface, pattern, action, origin };
}

/** A throwaway folder holding `files`, with symlinks in its own path resolved. */
export function folder(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gatehouse-test-")));
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

/** Session entries as Pi stores them, with only the fields the transcript reads. */
const entry = (fields: object) => fields as SessionEntry;
const message = (fields: object) => entry({ type: "message", message: fields });
export const said = (text: string) => message({ role: "user", content: [{ type: "text", text }] });
export const wrote = (text: string, ...calls: [id: string, name: string, args: object][]) =>
  message({
    role: "assistant",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...calls.map(([id, name, args]) => ({ type: "toolCall", id, name, arguments: args })),
    ],
  });
export const returned = (toolCallId: string, text: string, isError = false, toolName = "bash") =>
  message({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError });
export const decided = (data: DecisionRecord) => entry({ type: "custom", customType: DECISION_ENTRY, data });
export const other = entry;
