import { join } from "node:path";
import { homedir } from "node:os";

import { describe, expect, it } from "vitest";

import { ApprovalQueue, type Presenter, type PromptRequest } from "../../src/approval/queue";
import { oneLine, visible } from "../../src/approval/text";
import { describeTarget, readCall } from "../../src/call";
import type { ToolArguments } from "../../src/config";
import { filterFind, filterGrep } from "../../src/search";
import { folder } from "./helpers";

describe("readCall", () => {
  const read = (name: string, input: object, mappings: Record<string, ToolArguments> = {}, parameters?: unknown) =>
    readCall({ name, builtin: false, parameters }, input as Record<string, unknown>, "/w", mappings);
  const map = (over: Partial<ToolArguments>): ToolArguments => ({ read: [], write: [], host: [], ...over });

  it("knows Pi's own tools", () => {
    expect(read("read", { path: "~/x" }).paths).toEqual([{ surface: "read", path: join(homedir(), "x") }]);
    expect(read("edit", { path: "a" }).paths.map(({ surface }) => surface)).toEqual(["read", "write"]);
    expect(read("grep", { pattern: "x" }).paths).toEqual([{ surface: "read", path: "/w" }]);
    expect(read("read", { path: "file:///etc/a%20b" }).paths[0]?.path).toBe("/etc/a b");
    expect(read("bash", { command: "ls" }).shell).toMatchObject({ command: "ls", kind: "bash" });
  });

  it("follows the mapping of a third-party tool", () => {
    const shape = read(
      "web_get",
      { req: { url: "https://a.com/x" }, out: ["f1", "f2"] },
      { "web_*": map({ host: ["req.url"], write: ["out"] }) },
    );
    expect(shape.hosts).toEqual([{ host: "a.com", port: 443 }]);
    expect(shape.paths.map(({ path }) => path)).toEqual(["/w/f1", "/w/f2"]);
    expect(shape.unreadable).toEqual([]);
  });

  it("prefers the more specific mapping", () => {
    const shape = read("web_get", { a: "x", b: "y" }, { "*": map({ read: ["a"] }), "web_*": map({ read: ["b"] }) });
    expect(shape.paths.map(({ path }) => path)).toEqual(["/w/y"]);
  });

  it("reports a mapped argument of another type", () => {
    expect(read("run", { cmd: ["ls"] }, { run: map({ command: "cmd" }) }).unreadable).toEqual(["cmd"]);
    expect(read("get", { url: 5 }, { get: map({ host: ["url"] }) }).unreadable).toEqual(["url"]);
  });

  it("suspects an unmapped tool that takes a command", () => {
    const schema = { properties: { command: { type: "string" } } };
    expect(read("bg_run", { command: "ls" }, {}, schema).suspectedShell).toBe("command");
    expect(read("mcp__x__run", { command: "ls" }, {}, schema).suspectedShell).toBeUndefined();
  });

  it("describes a call in one line", () => {
    const input = { pattern: "x", path: "src" };
    expect(describeTarget("grep", input, read("grep", input))).toBe('"x" in /w/src');
  });
});

describe("text shown in the dialog", () => {
  it("spells out what would hide or repaint", () => {
    expect(visible("a\u001b[2Kb\u202ec\tz")).toBe("a\\x1b[2Kb\\u202ec    z");
    expect(oneLine("a\nb")).toBe("a⏎b");
    expect(oneLine("x".repeat(20), 10)).toHaveLength(10);
  });
});

describe("search results", () => {
  const root = folder({ "a.txt": "", "keys/b-1- c": "", "keys/k": "" });
  const closed = (path: string) => path.startsWith(join(root, "keys"));

  it("drops grep lines from closed files, context lines included", () => {
    const text = ["a.txt:1: see keys/k:1: x", "keys/k:3: SECRET", "keys/k-4- more", "keys/b-1- c:2: SECRET"].join("\n");
    const result = filterGrep(text, root, closed);
    expect(result).toContain("a.txt:1: see keys/k:1: x");
    expect(result).not.toContain("SECRET");
    expect(result).not.toContain("more");
    expect(result).toContain("[gatehouse]");
  });

  it("leaves clean results alone", () => {
    expect(filterGrep("a.txt:1: x", root, closed)).toBe("a.txt:1: x");
    expect(filterFind("a.txt", root, closed)).toBe("a.txt");
    expect(filterFind("a.txt\nkeys/k", root, closed)).not.toContain("keys/k");
  });
});

describe("ApprovalQueue", () => {
  const request = (over: Partial<PromptRequest> = {}): PromptRequest => ({
    tool: "bash", target: "ls", reasons: [], cwd: "/w", subagent: false, offers: [], ...over,
  });

  it("asks one at a time", async () => {
    let open = 0;
    const seen: string[] = [];
    const presenter: Presenter = async (view) => {
      expect(++open).toBe(1);
      seen.push(view.pending()[0]?.request.target ?? "");
      await new Promise((r) => setTimeout(r, 5));
      open--;
      return { answer: { choice: "once" } };
    };
    const queue = new ApprovalQueue(() => presenter);
    await Promise.all(["a", "b", "c"].map((target) => queue.ask(request({ target }))));
    expect(seen).toEqual(["a", "b", "c"]);
  });

  it("answers a script's calls together, but only those that were on screen", async () => {
    let shown = 0;
    const queue = new ApprovalQueue(() => async (view) => {
      shown++;
      await new Promise((r) => setTimeout(r, 5));
      const all = [...view.pending()];
      if (shown === 1) void queue.ask(request({ group: "s", target: "late" }));
      return { answer: { choice: "deny" }, all };
    });
    const answers = await Promise.all([1, 2, 3].map(() => queue.ask(request({ group: "s" }))));
    expect(answers.map(({ choice }) => choice)).toEqual(["deny", "deny", "deny"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(shown).toBe(2);
  });

  it("withdraws prompts, open ones included", async () => {
    const queue = new ApprovalQueue(() => (view) =>
      new Promise((resolve) =>
        view.signal.addEventListener("abort", () => resolve({ answer: { choice: "unanswered", reason: "gone" } })),
      ),
    );
    const script = queue.ask(request({ group: "s" }));
    const other = queue.ask(request({ signal: AbortSignal.timeout(10) }));
    queue.cancelGroup("s", "the script ended");
    expect(await script).toEqual({ choice: "unanswered", reason: "the script ended" });
    expect((await other).choice).toBe("unanswered");
  });

  it("never waits without a screen", async () => {
    expect((await new ApprovalQueue(() => undefined).ask(request())).choice).toBe("unanswered");
  });
});
