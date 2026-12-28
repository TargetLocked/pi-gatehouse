import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type CheckAccess, namesPath, runCheck } from "../../src/reviewer/checks";
import { folder } from "./helpers";

const cwd = folder({
  "a.py": "import os\nos.remove('x')\n",
  "long.txt": Array.from({ length: 3_000 }, (_, i) => `line ${i + 1}`).join("\n"),
  "sub/b.txt": "one\nTwo needle\n",
  "closed/c.txt": "needle",
  "node_modules/d.txt": "needle",
  "bin.dat": "a\0b",
  "keys.txt": "token = ghp_abcdefghijklmnopqrstuvwxyz012345",
});
const access: CheckAccess = {
  cwd,
  home: "/home/me",
  refuse: (path) => (path.includes("closed") || !path.startsWith(cwd) ? "it is closed" : undefined),
  pendingChange: () => undefined,
};
const check = (name: string, args: Record<string, unknown>, over: Partial<CheckAccess> = {}) =>
  runCheck({ name, arguments: args as never }, { ...access, ...over }, new AbortController().signal);

describe("read_file", () => {
  it("reads a file in pages", async () => {
    expect((await check("read_file", { path: "a.py" })).text).toContain("os.remove('x')");
    const { text } = await check("read_file", { path: "long.txt" });
    expect(text.length).toBeLessThan(10_300);
    const next = Number(/more lines, from line (\d+)\)$/.exec(text)?.[1]);
    expect((await check("read_file", { path: "long.txt", first_line: next })).text).toContain(`holds:\nline ${next}\n`);
  });

  it("masks secrets and does not print a binary file", async () => {
    expect((await check("read_file", { path: "keys.txt" })).text).not.toContain("ghp_");
    expect((await check("read_file", { path: "bin.dat" })).text).toContain("binary file of 3 bytes");
  });

  it("refuses what is closed, and does not hang on a pipe", async () => {
    expect(await check("read_file", { path: "closed/c.txt" })).toEqual({ text: "Not opened: it is closed.", isError: true });
    expect(await check("read_file", { path: "~/x" })).toMatchObject({ isError: true });
    execFileSync("mkfifo", [join(cwd, "pipe")]);
    expect((await check("read_file", { path: "pipe" })).text).toContain("not a regular file");
    expect((await check("read_file", { path: "sub" })).text).toContain("it is a folder");
  });

  it("shows what a file is about to hold", async () => {
    const pendingChange = () => ({ call: "Call [4]", content: "NEW" });
    expect((await check("read_file", { path: "a.py" }, { pendingChange })).text).toMatch(/Call \[4\] replaces .* has not finished. It writes:\nNEW/);
    const edit = () => ({ call: "Call [4]", change: "EDIT" });
    expect((await check("read_file", { path: "a.py" }, { pendingChange: edit })).text).toMatch(/EDIT[\s\S]*Before that change[\s\S]*os.remove/);
    expect((await check("list_folder", { path: "nope" }, { pendingChange })).text).toContain("does not exist yet. Call [4] will create it");
  });
});

describe("list_folder and search_text", () => {
  it("lists a folder, and says when a path does not exist", async () => {
    const { text } = await check("list_folder", { path: "." });
    expect(text).toMatch(/a\.py {2}\d+ bytes, changed/);
    expect(text).toMatch(/sub {2}folder/);
    expect(await check("list_folder", { path: "nope" })).toEqual({ text: `${join(cwd, "nope")} does not exist.`, isError: false });
  });

  it("finds a text, without closed files, dependencies and links", async () => {
    symlinkSync(join(cwd, "closed/c.txt"), join(cwd, "sub/link"));
    const { text } = await check("search_text", { path: ".", text: "NEEDLE" });
    expect(text).toContain("sub/b.txt:2: Two needle");
    expect(text.match(/needle/g)).toHaveLength(1);
    expect(text).toContain("closed to you: 1");
    expect((await check("search_text", { path: "sub/b.txt", text: "needle" })).text).toContain(":2: Two needle");
  });

  it("refuses a check it does not know", async () => {
    expect(await check("bash", { path: "." })).toMatchObject({ isError: true });
    expect(await check("search_text", { path: "." })).toMatchObject({ isError: true });
  });
});

describe("namesPath", () => {
  const places = { cwd: "/w/project", home: "/home/me" };
  it.each([
    ["python /tmp/x.py", "/tmp/x.py"],
    ["rm -rf /tmp/build/", "/tmp/build"],
    ["rm -rf /tmp/build/*", "/tmp/build"],
    ["cat <'/tmp/x.py';ls", "/tmp/x.py"],
    ["cat ~/notes", "/home/me/notes"],
    ["run --file=../x.py", "/w/x.py"],
  ])("%j names %s", (command, path) => {
    expect(namesPath({ command }, path, places)).toBe(true);
  });

  it.each([
    ["cd /tmp && python x.py", "/tmp/x.py"],
    ["ls /tmp/x.python", "/tmp/x.py"],
    ["ls /tmp/a/b", "/tmp/a"],
    ["ls /tmp", "/tmp/a"],
    ["ls /home/me", "/home/me/.ssh"],
  ])("%j does not name %s", (command, path) => {
    expect(namesPath({ command }, path, places)).toBe(false);
  });

  it("looks in nested arguments", () => {
    expect(namesPath({ options: [{ file: "/tmp/x" }] }, "/tmp/x", places)).toBe(true);
  });
});
