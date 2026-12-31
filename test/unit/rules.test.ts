import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { canonicalHost, hostOfUrl, matchesHost, parseHostPattern } from "../../src/rules/hosts";
import { coversPattern, matchesPath, parsePathPattern } from "../../src/rules/paths";
import { Policy } from "../../src/rules/policy";
import type { Rule } from "../../src/types";
import { folder, rule } from "./helpers";

const context = { cwd: "/work/app", home: "/home/me" };
const pattern = (source: string) => parsePathPattern(source, context);

describe("path patterns", () => {
  it.each([
    ["~/.ssh", "/home/me/.ssh/id_rsa", true],
    ["~/.ssh/", "/home/me/.ssh", true],
    ["~/.ssh/**", "/home/me/.ssh", true],
    ["~/.ssh", "/home/me/.sshx", false],
    ["./src", "/work/app/src/a/b.ts", true],
    ["src", "/work/app/src", true],
    ["../other", "/work/other/x", true],
    ["**/.env", "/anywhere/deep/.env", true],
    ["**/.env", "/work/app/.envrc", false],
    ["**/.env.*", "/work/app/.env.local", true],
    ["./*.md", "/work/app/a.md", true],
    ["./*.md", "/work/app/docs/a.md", false],
    ["/data/file[1].txt", "/data/file[1].txt", true],
    ["/data/file[1].txt", "/data/file1.txt", false],
  ])("%s on %s: %s", (source, path, expected) => {
    expect(matchesPath(pattern(source), path)).toBe(expected);
  });

  it("knows which pattern covers which", () => {
    expect(coversPattern(pattern("~"), pattern("~/.ssh"))).toBe(true);
    expect(coversPattern(pattern("~/.ssh"), pattern("~"))).toBe(false);
    expect(coversPattern(pattern("**/.env"), pattern("./.env"))).toBe(true);
    expect(coversPattern(pattern("./**"), pattern("**/.env"))).toBe(false);
  });

  it("ignores case where the file system does", () => {
    const mac = parsePathPattern("~/.SSH", { ...context, ignoreCase: true });
    expect(matchesPath(mac, "/home/me/.ssh/id")).toBe(true);
    expect(matchesPath(pattern("~/.SSH"), "/home/me/.ssh/id")).toBe(false);
  });

  it.each(["", "  ", "**/../x", "a\0b"])("rejects %j", (source) => {
    expect(() => pattern(source)).toThrow();
  });
});

describe("host patterns", () => {
  it.each([
    ["example.com", "example.com", 443, true],
    ["example.com", "EXAMPLE.com.", 443, true],
    ["example.com", "api.example.com", 443, false],
    ["*.example.com", "api.example.com", 443, true],
    ["*.example.com", "example.com", 443, false],
    ["*.example.com", "badexample.com", 443, false],
    ["example.com:443", "example.com", 80, false],
    ["*:22", "example.com", 22, true],
    ["127.0.0.1", "127.1", 80, true],
  ])("%s on %s:%i: %s", (source, host, port, expected) => {
    expect(matchesHost(parseHostPattern(source), { host, port })).toBe(expected);
  });

  it.each(["https://example.com", "example.com/path", "user@example.com", "a*b.com", "example.com:99999"])(
    "rejects %s",
    (source) => {
      expect(() => parseHostPattern(source)).toThrow();
    },
  );

  it("reads the host a URL really leads to", () => {
    expect(hostOfUrl("https://good.com@evil.com/x")).toEqual({ host: "evil.com", port: 443 });
    expect(hostOfUrl("example.com:8080/x")).toEqual({ host: "example.com", port: 8080 });
    expect(canonicalHost("0x7f.1")).toBe("127.0.0.1");
    expect(hostOfUrl("  ")).toBeUndefined();
  });
});

describe("Policy", () => {
  const policy = (rules: Rule[], session: Rule[] = []) =>
    new Policy({ ...context, rules, sessionRules: () => session, protectedPaths: ["/work/app/.pi/gatehouse.json"] });
  const read = (p: Policy, path: string) => p.path("read", path).rule?.action;

  it("reads the project freely and leaves the rest open by default", () => {
    const p = policy([]);
    expect(read(p, "/work/app/a.ts")).toBe("allow");
    expect(read(p, "/work/app/.env")).toBe("auto");
    expect(read(p, "/etc/passwd")).toBeUndefined();
    expect(p.path("write", "/work/app/a.ts").rule).toBeUndefined();
    expect(p.tool("bash")).toBeUndefined();
    expect(p.tool("codemode")?.action).toBe("allow");
  });

  it("asks before a write to what later runs without gatehouse or speaks for you", () => {
    const write = (p: Policy, path: string) => p.path("write", path).rule?.action;
    for (const path of [".pi/agents/a.md", ".pi/workflows/a.js", ".pi/prompts/a.md", ".agents/agents/a.md", ".agents/workflows/a.js"]) {
      expect(write(policy([]), `/work/app/${path}`)).toBe("ask");
      expect(write(policy([rule("write", `./${path.split("/")[0]}`, "allow")]), `/work/app/${path}`)).toBe("allow");
    }
    expect(write(policy([]), "/work/app/.pi/skills/a/SKILL.md")).toBeUndefined();
    expect(write(policy([]), "/work/app/.agents/skills/a/SKILL.md")).toBeUndefined();
  });

  it("prefers the more specific rule, in any order", () => {
    const rules = [rule("read", "~", "deny"), rule("read", "~/notes", "allow"), rule("read", "~/notes/private", "ask")];
    for (const order of [rules, [...rules].reverse()]) {
      const p = policy(order);
      expect(read(p, "/home/me/x")).toBe("deny");
      expect(read(p, "/home/me/notes/a")).toBe("allow");
      expect(read(p, "/home/me/notes/private/a")).toBe("ask");
    }
  });

  it("takes the stricter rule when neither covers the other", () => {
    const p = policy([rule("read", "**/*.pem", "deny"), rule("read", "~/keys", "allow")]);
    expect(read(p, "/home/me/keys/a.pem")).toBe("deny");
  });

  it("takes the stricter rule when a pattern is in two lists", () => {
    for (const rules of [[rule("tools", "x", "allow"), rule("tools", "x", "deny")], [rule("tools", "x", "deny"), rule("tools", "x", "allow")]]) {
      expect(policy(rules).tool("x")?.action).toBe("deny");
    }
  });

  it("lets your own rules replace the defaults", () => {
    const p = policy([rule("read", "./**", "ask")]);
    expect(read(p, "/work/app/.env")).toBe("ask");
  });

  it("lets a project tighten but never loosen", () => {
    const p = policy([
      rule("tools", "bash", "ask"),
      rule("tools", "bash", "allow", "project"),
      rule("tools", "web", "allow", "project"),
      rule("tools", "deploy", "deny", "project"),
      rule("tools", "deploy", "allow"),
    ]);
    expect(p.tool("bash")?.action).toBe("ask");
    expect(p.tool("web")).toBeUndefined();
    expect(p.tool("deploy")?.action).toBe("deny");
  });

  it("puts session rules above both config files", () => {
    const session: Rule[] = [];
    const p = policy([rule("hosts", "example.com", "deny"), rule("write", "./gen", "deny", "project")], session);
    expect(p.host({ host: "example.com", port: 443 })?.action).toBe("deny");
    session.push(rule("hosts", "example.com", "allow", "session"), rule("write", "./gen", "allow", "session"));
    expect(p.host({ host: "example.com", port: 443 })?.action).toBe("allow");
    expect(p.path("write", "/work/app/gen/x").rule?.action).toBe("allow");
  });

  it("keeps a wildcard host rule away from this machine", () => {
    const p = policy([rule("hosts", "*", "allow"), rule("hosts", "127.0.0.1:3000", "allow")]);
    expect(p.host({ host: "example.com", port: 443 })?.action).toBe("allow");
    for (const host of ["localhost", "127.0.0.2", "169.254.169.254", "::1", "0.0.0.0"]) {
      expect(p.host({ host, port: 80 })).toBeUndefined();
    }
    expect(p.host({ host: "127.0.0.1", port: 3000 })?.action).toBe("allow");
  });

  it("follows links to where they lead", () => {
    const root = folder({ "secret/key": "x", "app/a.txt": "x" });
    symlinkSync(join(root, "secret"), join(root, "app/link"));
    symlinkSync(join(root, "secret/new"), join(root, "app/dangling"));
    const p = new Policy({ cwd: join(root, "app"), home: root, rules: [rule("write", "~/secret", "deny"), rule("write", "./", "allow")] });
    expect(p.path("read", join(root, "app/link/key"))).toEqual({ rule: undefined, escapes: true });
    expect(p.path("write", join(root, "app/link/new")).rule?.action).toBe("deny");
    expect(p.path("write", join(root, "app/dangling")).rule?.action).toBe("deny");
  });

  it("never opens the protected files, not even through a link", () => {
    const root = folder({ "app/.pi/gatehouse.json": "{}" });
    mkdirSync(join(root, "app/sub"));
    symlinkSync(join(root, "app/.pi"), join(root, "app/sub/x"));
    const p = new Policy({
      cwd: join(root, "app"),
      home: root,
      rules: [rule("write", "/", "allow")],
      protectedPaths: [join(root, "app/.pi/gatehouse.json")],
    });
    expect(p.path("write", join(root, "app/.pi/gatehouse.json")).rule).toMatchObject({ action: "deny", origin: "built-in" });
    expect(p.path("write", join(root, "app/sub/x/gatehouse.json")).rule?.action).toBe("deny");
    expect(p.path("write", join(root, "app/other")).rule?.action).toBe("allow");
  });

  it("reports a rule it cannot read and keeps the others", () => {
    const p = policy([rule("hosts", "https://x.com", "allow"), rule("hosts", "y.com", "deny")]);
    expect(p.issues).toHaveLength(1);
    expect(p.host({ host: "y.com" })?.action).toBe("deny");
  });
});
