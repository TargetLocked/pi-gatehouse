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
      "rules": { "tools": { "ask": ["bash"] }, "read": { "deny": ["~/.ssh", "~/.aws"], "auto": "~/notes" } },
      "toolArguments": { "run": { "command": "cmd", "read": "file" } }
    }`).load();
    expect(issues).toEqual([]);
    expect(config.reviewer).toMatchObject({ model: "a/b", timeoutMs: 5, enabled: true });
    expect(config.sandbox).toMatchObject({ unsandboxed: "deny", runtime: { allowPty: true } });
    expect(config.rules.map(({ surface, pattern, action, origin }) => [surface, pattern, action, origin])).toEqual([
      ["tools", "bash", "ask", "global"],
      ["read", "~/.ssh", "deny", "global"],
      ["read", "~/.aws", "deny", "global"],
      ["read", "~/notes", "auto", "global"],
    ]);
    expect(config.toolArguments.run).toEqual({ command: "cmd", read: ["file"], write: [], host: [] });
  });

  it("asks for everything when your file is broken", () => {
    const { config, issues } = setup(`{ "rules": `).load();
    expect(issues[0]).toMatch(/could not be read/);
    expect(config.rules).toMatchObject([{ surface: "tools", pattern: "*", action: "ask" }]);
  });

  it("falls back to ask for an unknown list, and names what it does not know", () => {
    const { config, issues } = setup(`{ "rules": { "tools": { "denny": ["x"], "ask": ["y", 1], "deny": {} }, "bash": {} }, "sandbx": {}, "sandbox": { "runtime": { "network": {} } } }`).load();
    expect(config.rules).toMatchObject([{ pattern: "x", action: "ask" }, { pattern: "y", action: "ask" }]);
    expect(issues).toHaveLength(6);
  });

  it("never loosens a pattern that carries its action, and says where it belongs", () => {
    const { config, issues } = setup(`{ "rules": { "read": { "~/.ssh": "deny", "~/notes": "allow", "~/x": "yes" } } }`).load();
    expect(config.rules.map(({ pattern, action }) => [pattern, action])).toEqual([["~/.ssh", "deny"], ["~/notes", "ask"], ["~/x", "ask"]]);
    expect(issues).toHaveLength(3);
    expect(issues[1]).toMatch(/read "~\/notes" must be in one of the lists allow, auto, ask, deny; using "ask"/);
  });

  it("ships an example that reads without a problem", () => {
    const { config, issues } = setup(readFileSync(new URL("../../config/config.example.jsonc", import.meta.url), "utf8")).load();
    expect(issues).toEqual([]);
    expect(config.rules).toContainEqual(expect.objectContaining({ surface: "read", pattern: "~/.ssh", action: "deny" }));
  });

  it("takes only rules from a project", () => {
    const { config, issues } = setup(undefined, `{ "rules": { "tools": { "deny": ["bash"] } }, "sandbox": { "enabled": false } }`).load();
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

  it("adds to a list once, and takes the pattern out of every other one", () => {
    const { agentDir, load } = setup(`{
  "rules": {
    "hosts": {
      "allow": [
        "a.com", // first
        "b.com",
      ],
      "ask": ["c.com", "x.com"],
      "denny": ["x.com"],
      "deny": "x.com",
      "x.com": "deny",
    },
  },
}`);
    const file = globalConfigFile(agentDir);
    saveRule(file, "hosts", "x.com", "allow");
    saveRule(file, "hosts", "x.com", "allow");
    expect(readFileSync(file, "utf8")).toBe(`{
  "rules": {
    "hosts": {
      "allow": [
        "a.com", // first
        "b.com",
        "x.com",
      ],
      "ask": ["c.com", ],
      "denny": [],
    },
  },
}`);
    expect(load().config.rules.map(({ pattern, action }) => `${pattern} ${action}`)).toEqual(["a.com allow", "b.com allow", "x.com allow", "c.com ask"]);
  });

  it.each([
    [`["x"]`, `[]`],
    [`["x",]`, `[]`],
    [`["x", "a"]`, `["a"]`],
    [`["a", "x", "b"]`, `["a", "b"]`],
    [`["a", "x"]`, `["a", ]`],
    [`["a", "x", ]`, `["a", ]`],
    [`[\n"a", // a\n"x" // x\n]`, `[\n"a", // a\n// x\n]`],
    [`[\n  "a", // a\n  "x",\n  "b"\n]`, `[\n  "a", // a\n  "b"\n]`],
    [`["a", "x", "x"]`, `["a", ]`],
  ])("takes x out of %j", (before, after) => {
    const { agentDir, load } = setup(`{ "rules": { "tools": {\n"allow": ["y"],\n"ask": ${before}\n} } }`);
    const file = globalConfigFile(agentDir);
    saveRule(file, "tools", "x", "allow");
    expect(readFileSync(file, "utf8")).toContain(`"ask": ${after}`);
    expect(load().issues).toEqual([]);
    expect(load().config.rules).toContainEqual(expect.objectContaining({ pattern: "x", action: "allow" }));
    expect(load().config.rules).not.toContainEqual(expect.objectContaining({ pattern: "x", action: "ask" }));
  });

  it("turns a single pattern into a list when another joins it", () => {
    const { agentDir, load } = setup(`{ "rules": { "write": { "allow": "~/a" } } }`);
    saveRule(globalConfigFile(agentDir), "write", "~/b", "allow");
    expect(load().config.rules).toMatchObject([{ pattern: "~/a", action: "allow" }, { pattern: "~/b", action: "allow" }]);
  });

  it("leaves a broken file alone", () => {
    const { agentDir } = setup("{ nope");
    expect(() => saveRule(globalConfigFile(agentDir), "tools", "x", "allow")).toThrow(/syntax error/);
    expect(readFileSync(globalConfigFile(agentDir), "utf8")).toBe("{ nope");
  });
});
