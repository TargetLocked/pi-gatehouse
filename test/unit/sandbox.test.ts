import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { Policy } from "../../src/rules/policy";
import { type CommandOutcome, explainBlocks, findBlocks, HOST_REASON, isRelevant } from "../../src/sandbox/blocks";
import { ignoreFile, placeholders } from "../../src/sandbox/git";
import { canWrite, findGitFolders, gitCodePaths, isHidden, translatePolicy } from "../../src/sandbox/policy";
import type { Rule } from "../../src/types";
import { folder, rule } from "./helpers";

function translate(rules: Rule[], { platform = "linux" as NodeJS.Platform, protectedPaths = [] as string[] } = {}) {
  const home = folder({ "app/a.txt": "", "out/x": "", ".ssh/id": "" });
  const cwd = join(home, "app");
  const policy = new Policy({ cwd, home, rules, protectedPaths: protectedPaths.map((p) => join(home, p)) });
  return { home, cwd, policy, fs: translatePolicy(policy, { platform, writeRoots: [cwd] }) };
}
const literal = (path: string) => ({ path, literal: true });

describe("translatePolicy", () => {
  it("opens the project for writing and nothing else", () => {
    const { fs, cwd, home } = translate([]);
    expect(fs.allowWrite).toEqual([literal(cwd)]);
    expect(fs.denyRead).toEqual([]);
    expect(canWrite(fs, join(cwd, "x"))).toBe(true);
    expect(canWrite(fs, join(home, "x"))).toBe(false);
  });

  it("treats ask like deny, because a running command cannot ask", () => {
    const { fs, home, cwd } = translate([rule("read", "~/.ssh", "ask"), rule("write", "./dist", "ask")]);
    expect(isHidden(fs, join(home, ".ssh/id"))).toBe(true);
    expect(canWrite(fs, join(cwd, "dist/x"))).toBe(false);
    expect(fs.denyWrite).toContainEqual(literal(join(cwd, "dist")));
  });

  it("keeps exceptions inside a hidden folder, and what is closed inside those", () => {
    const { fs, home } = translate([rule("read", "~", "deny"), rule("read", "~/app", "allow"), rule("read", "~/app/keys", "deny")]);
    expect(fs.allowRead).toContainEqual(literal(join(home, "app")));
    expect(isHidden(fs, join(home, "x"))).toBe(true);
    expect(isHidden(fs, join(home, "app/a.txt"))).toBe(false);
    expect(isHidden(fs, join(home, "app/keys/k"))).toBe(true);
  });

  it("can make the whole project read-only", () => {
    const { fs, cwd } = translate([rule("write", "./", "deny")]);
    expect(fs.allowWrite).toEqual([]);
    expect(canWrite(fs, join(cwd, "a.txt"))).toBe(false);
  });

  it("says when Linux cannot enforce a rule as written", () => {
    const { fs } = translate([rule("write", "./*.lock", "deny")]);
    expect(fs.errors[0]).toMatch(/wildcard/);
    expect(translate([rule("write", "./*.lock", "deny")], { platform: "darwin" }).fs.errors).toEqual([]);
    const { fs: open } = translate([rule("write", "~/*.log", "allow")]);
    expect(open.errors).toEqual([]);
    expect(open.notes[0]).toMatch(/bash cannot write there/);
  });

  it("notes an exception that the sandbox cannot make", () => {
    const { fs } = translate([rule("write", "./gen", "deny"), rule("write", "./gen/ok", "allow")]);
    expect(fs.notes[0]).toMatch(/exception/);
    expect(fs.errors).toEqual([]);
  });

  it("closes the protected files even inside an open folder", () => {
    const { fs, home } = translate([rule("write", "~", "allow")], { protectedPaths: ["agent/settings.json"] });
    expect(canWrite(fs, join(home, "agent/settings.json"))).toBe(false);
    expect(canWrite(fs, join(home, "agent/x"))).toBe(true);
  });

  it("creates an open folder that is missing, but not a file", () => {
    const { fs, home } = translate([rule("write", "~/.npm/", "allow"), rule("write", "~/.npmrc", "allow"), rule("write", "~/out/", "allow")]);
    expect(fs.createFolders).toEqual([join(home, ".npm")]);
    expect(fs.missing.map(({ source }) => source)).toEqual(["~/.npmrc"]);
    expect(translate([rule("write", "~/.npm/", "allow")], { platform: "darwin" }).fs.createFolders).toEqual([]);
  });
});

describe("findGitFolders", () => {
  const git = (path: string) => {
    mkdirSync(join(path, "objects"), { recursive: true });
    writeFileSync(join(path, "HEAD"), "ref: x");
  };

  it("finds the folder above a subfolder, and nothing for an ordinary project", () => {
    const root = folder({ "sub/a": "" });
    git(join(root, ".git"));
    expect(findGitFolders(join(root, "sub"))).toEqual([join(root, ".git")]);
    expect(findGitFolders(root)).toEqual([]);
  });

  it("finds a worktree's own and shared folders, and their code", () => {
    const root = folder({ "tree/.git": "", "main/.git/config": "" });
    const own = join(root, "main/.git/worktrees/tree");
    git(join(root, "main/.git"));
    git(own);
    writeFileSync(join(own, "commondir"), "../..\n");
    writeFileSync(join(root, "tree/.git"), `gitdir: ${own}\n`);
    expect(findGitFolders(join(root, "tree"))).toEqual([own, join(root, "main/.git")]);
    expect(gitCodePaths(join(root, "main/.git"))).toEqual([join(root, "main/.git/config")]);
  });
});

describe("the ignore file for git", () => {
  it("names the placeholders by where they will appear, after your own rules", () => {
    const root = folder({ "app/.vscode/settings.json": "", "app/.pi/x": "" });
    mkdirSync(join(root, ".git"));
    const app = join(root, "app");
    const paths = placeholders(app, [join(app, ".pi/extensions"), join(app, "made up/x"), join(root, "outside")]);
    expect(paths).toContain(join(app, ".pi/extensions"));
    expect(paths).not.toContain(join(app, ".vscode"));
    expect(placeholders(folder({ ".claude/commands/x.md": "" }), [])).toContainEqual(expect.stringMatching(/\.claude\/agents$/));
    const lines = ignoreFile(app, paths, "*.log\n").split("\n");
    expect(lines[0]).toBe("*.log");
    expect(lines).toContain("/app/.bashrc");
    expect(lines).toContain("/app/made\\ up");
    expect(lines.join()).not.toContain("outside");
  });
});

describe("findBlocks", () => {
  const { fs, cwd, home } = translate([rule("read", "~/.ssh", "deny"), rule("write", "~/new", "allow")]);
  const outcome = (over: Partial<CommandOutcome>): CommandOutcome => ({
    command: "x",
    cwd,
    output: "",
    failed: false,
    violations: [],
    fs,
    scratchDir: "/tmp/scratch",
    isProtected: () => false,
    hostHasRule: () => false,
    ...over,
  });

  it("reads hosts and tells our answer from the sandbox's own limits", () => {
    const violations = [
      `12:00 deny network-outbound example.com:443 (${HOST_REASON} no rule allows this host)`,
      "deny network-outbound local.test:80 (resolves to a private address)",
    ];
    expect(findBlocks(outcome({ violations }))).toEqual([
      { kind: "host", value: "example.com:443", certain: true },
      { kind: "host", value: "local.test:80", certain: true, fixed: "resolves to a private address" },
    ]);
  });

  it("skips writes that succeeded and folders that exist", () => {
    const violations = [`deny openat ${cwd}/x`, "deny openat /tmp/scratch/x", "deny openat /dev/null", `deny mkdir ${home}`, "deny mkdir /elsewhere/.new"];
    expect(findBlocks(outcome({ violations }))).toEqual([{ kind: "write", value: "/elsewhere/.new/", certain: true }]);
  });

  it("points to $TMPDIR instead of offering the shared temp folder", () => {
    const [block] = findBlocks(outcome({ violations: ["deny openat /tmp/x"] }));
    expect(block?.fixed).toContain("$TMPDIR");
  });

  it("explains an open place that does not exist yet", () => {
    const [block] = findBlocks(outcome({ violations: [`deny openat ${home}/new`], failed: true }));
    expect(block?.fixed).toMatch(/what exists already/);
  });

  it("says that git hooks stay closed", () => {
    const [block] = findBlocks(outcome({ violations: [`deny openat ${cwd}/.git/hooks/pre-commit`] }));
    expect(block?.fixed).toBeDefined();
  });

  it("infers a hidden file from a failed command", () => {
    const output = "cat: /x: No such file or directory";
    expect(findBlocks(outcome({ command: `cat ${home}/.ssh/id`, output, failed: true }))).toEqual([
      { kind: "read", value: `${home}/.ssh/id`, certain: false, byRule: true },
    ]);
    expect(findBlocks(outcome({ command: `cat ${home}/.ssh/id`, output, failed: false }))).toEqual([]);
  });

  it("keeps harmless background writes from the agent", () => {
    const block = { kind: "write", value: "/x/cache", certain: true } as const;
    expect(isRelevant(block, { failed: false, output: "fine" })).toBe(false);
    expect(isRelevant(block, { failed: true, output: "" })).toBe(true);
  });

  it("tells the agent what the user can run", () => {
    const text = explainBlocks([{ kind: "host", value: "example.com:443", certain: true }]);
    expect(text).toContain("/gatehouse allow host example.com)");
  });
});
