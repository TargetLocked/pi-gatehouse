/**
 * Search results can quote files that the search was not cleared to read, such
 * as a `.env` in the project. These take those lines out again.
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/** Drop the lines of `grep` output that come from a closed file. */
export function filterGrep(text: string, root: string, isClosed: (path: string) => boolean): string {
  if (!isFolder(root)) return text; // One file, which the call was cleared for.
  const closed = new Map<string, boolean>();
  const hidden = new Set<string>();
  const kept = text.split("\n").filter((line) => {
    // `path:12: text` for a match, `path-12- text` around it. A path can hold
    // the same characters, so every split that names a file counts.
    for (const { index } of line.matchAll(/[:-]\d+[:-] /g)) {
      const name = line.slice(0, index);
      let answer = closed.get(name);
      if (answer === undefined) {
        const path = join(root, name);
        answer = name !== "" && existsSync(path) && isClosed(path);
        closed.set(name, answer);
      }
      if (answer) {
        hidden.add(name);
        return false;
      }
    }
    return true;
  });
  if (!hidden.size) return text;
  const names = [...hidden].slice(0, 5).join(", ") + (hidden.size > 5 ? ` and ${hidden.size - 5} more` : "");
  return [
    ...kept,
    "",
    `[gatehouse] Matches in ${names} were left out, because reading ${hidden.size === 1 ? "that file" : "those files"} takes a permission of its own. Read a file directly if the task needs it.`,
  ].join("\n");
}

/** Drop the paths of `find` output that the rules deny. */
export function filterFind(text: string, root: string, isClosed: (path: string) => boolean): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const path = join(root, line);
    return !line || !existsSync(path) || !isClosed(path);
  });
  const hidden = lines.length - kept.length;
  if (!hidden) return text;
  return [...kept, "", `[gatehouse] ${hidden} ${hidden === 1 ? "path was" : "paths were"} left out by the user's rules.`].join("\n");
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
