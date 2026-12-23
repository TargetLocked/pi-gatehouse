import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
