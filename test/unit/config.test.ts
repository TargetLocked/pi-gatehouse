import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { globalConfigFile, loadConfig, projectConfigFile, saveRule } from "../../src/config";
import { folder } from "./helpers";

function setup(global?: string, project?: string) {
  const root = folder();
  const [agentDir, cwd] = [join(root, "agent"), join(root, "app")];
  for (const [file, text] of [
    [globalConfigFile(agentDir), global],
    [projectConfigFile(cwd), project],
  ] as const) {
    if (text === undefined) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return { agentDir, cwd, load: () => loadConfig(agentDir, cwd) };
}

describe("loadConfig", () => {
  it("works without any file", () => {
    const { config, issues } = setup().load();
    expect(issues).toEqual([]);
    expect(config.rules).toEqual([]);
    expect(config.sandbox).toMatchObject({ enabled: true, ifUnavailable: "ask", unsandboxed: "ask" });
  });

  it("reads comments, rules and settings", () => {
    const { config, issues } = setup(`{
      // mine
      "reviewer": { "model": "a/b", "timeoutMs": 5, },
      "sandbox": { "unsandboxed": "deny", "runtime": { "allowPty": true } },
      "rules": { "tools": { "bash": "ask" }, "read": { "~/.ssh": "deny" } },
      "toolArguments": { "run": { "command": "cmd", "read": "file" } }
    }`).load();
    expect(issues).toEqual([]);
    expect(config.reviewer).toMatchObject({ model: "a/b", timeoutMs: 5, enabled: true });
    expect(config.sandbox).toMatchObject({ unsandboxed: "deny", runtime: { allowPty: true } });
    expect(config.rules.map(({ surface, pattern, action, origin }) => [surface, pattern, action, origin])).toEqual([
      ["tools", "bash", "ask", "global"],
      ["read", "~/.ssh", "deny", "global"],
    ]);
    expect(config.toolArguments.run).toEqual({ command: "cmd", read: ["file"], write: [], host: [] });
  });

  it("asks for everything when your file is broken", () => {
    const { config, issues } = setup(`{ "rules": `).load();
    expect(issues[0]).toMatch(/could not be read/);
    expect(config.rules).toMatchObject([{ surface: "tools", pattern: "*", action: "ask" }]);
  });

  it("falls back to ask for an unknown action, and names what it does not know", () => {
    const { config, issues } = setup(`{ "rules": { "tools": { "x": "yes" }, "bash": {} }, "sandbx": {}, "sandbox": { "runtime": { "network": {} } } }`).load();
    expect(config.rules).toMatchObject([{ pattern: "x", action: "ask" }]);
    expect(issues).toHaveLength(4);
  });

  it("takes only rules from a project", () => {
    const { config, issues } = setup(undefined, `{ "rules": { "tools": { "bash": "deny" } }, "sandbox": { "enabled": false } }`).load();
    expect(config.sandbox.enabled).toBe(true);
    expect(config.rules).toMatchObject([{ pattern: "bash", origin: "project" }]);
    expect(issues[0]).toMatch(/a project can only add rules/);
  });
});

describe("saveRule", () => {
  it("creates the file, and keeps comments in an existing one", () => {
    const { agentDir, load } = setup();
    const file = globalConfigFile(agentDir);
    saveRule(file, "hosts", "example.com", "allow");
    writeFileSync(file, readFileSync(file, "utf8").replace("{", "{\n  // keep me"));
    saveRule(file, "write", "~/.npm/", "allow");
    saveRule(file, "hosts", "example.com", "deny");
    expect(readFileSync(file, "utf8")).toContain("// keep me");
    expect(load().config.rules).toMatchObject([
      { surface: "hosts", pattern: "example.com", action: "deny" },
      { surface: "write", pattern: "~/.npm/", action: "allow" },
    ]);
  });

  it("leaves a broken file alone", () => {
    const { agentDir } = setup("{ nope");
    expect(() => saveRule(globalConfigFile(agentDir), "tools", "x", "allow")).toThrow(/syntax error/);
    expect(readFileSync(globalConfigFile(agentDir), "utf8")).toBe("{ nope");
  });
});
