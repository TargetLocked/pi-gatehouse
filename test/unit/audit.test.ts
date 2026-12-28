import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AuditLog, type AuditRecord, type CallRecord, type SandboxBlock } from "../../src/audit/log";
import { redact } from "../../src/audit/redact";
import { denialReport, FOLLOWED_IN_A_ROW, suggestChanges } from "../../src/audit/report";
import { folder } from "./helpers";

const base = { time: "t", session: "s", cwd: "/w", callId: "1", tool: "bash", target: "ls" };
const call = (over: Partial<CallRecord>): CallRecord => ({ ...base, type: "call", decision: "deny", source: "auto", ms: 1, ...over });
const blocked = (...blocks: SandboxBlock[]): AuditRecord => ({ ...base, type: "sandbox", decision: "deny", source: "sandbox", blocks });

describe("redact", () => {
  it.each([
    ["curl -H 'Authorization: Bearer abcdefghijk123'", "abcdefghijk123"],
    ["git clone https://me:hunter2@host/x", "hunter2"],
    ["API_KEY=abc123 run", "abc123"],
    ["run --password 's3 cret'", "s3 cret"],
    ["echo ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdef"],
  ])("masks %s", (text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });

  it("leaves ordinary commands alone", () => {
    expect(redact("npm run test -- --token-limit=5 src/tokens.ts")).toContain("src/tokens.ts");
    expect(redact("git commit -m 'fix login'")).toBe("git commit -m 'fix login'");
  });

  it.each(["r", "a-", "a.", "token", "-", "https://"])("is quick on a long run of %j", (piece) => {
    const start = performance.now();
    redact(piece.repeat(50_000 / piece.length));
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("AuditLog", () => {
  it("writes private lines and reads them back, broken ones aside", () => {
    const file = join(folder(), "logs/audit.jsonl");
    const log = new AuditLog(file, () => true);
    log.write(call({}));
    log.write(blocked());
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    expect(log.read().map(({ type }) => type)).toEqual(["call", "sandbox"]);
  });

  it("reports a failing disk once", () => {
    const onFailure = vi.fn();
    const log = new AuditLog(join(folder({ file: "" }), "file/audit.jsonl"), () => true, onFailure);
    log.write(call({}));
    log.write(call({}));
    expect(onFailure).toHaveBeenCalledOnce();
  });
});

describe("the report", () => {
  it("groups denials by who decided", () => {
    const text = denialReport([
      call({ reason: "too risky" }),
      call({ reason: "too risky" }),
      call({ source: "manual" }),
      call({ decision: "allow" }),
      blocked({ kind: "host", value: "a.com:443", certain: true }),
    ]);
    expect(text).toContain("4 calls decided: 1 allowed, 3 denied");
    expect(text).toContain("Denied by the reviewer: 2\n  2× bash: ls (too risky)");
    expect(text).toContain("Denied by you: 1");
    expect(text).toContain("host a.com:443");
  });

  it("suggests rules for what no rule allowed, never for what one closed", () => {
    const suggestions = suggestChanges(
      [
        blocked({ kind: "host", value: "a.com:443", certain: true }, { kind: "host", value: "b.com:443", certain: true, byRule: true }),
        blocked({ kind: "write", value: "/home/me/.npm/_cacache/x", certain: true }, { kind: "write", value: "/home/me/.npm/_logs/y", certain: true }),
        blocked({ kind: "write", value: "/home/me/.bashrc", certain: true, fixed: "never" }),
        blocked({ kind: "write", value: "/home/me/.cache/uv/", certain: true }),
      ],
      "/home/me",
    );
    expect(suggestions.map(({ offer, action }) => `${offer.surface} ${offer.pattern} ${action}`)).toEqual([
      "write /home/me/.npm/ allow",
      "hosts a.com allow",
      "write /home/me/.cache/uv/ allow",
    ]);
  });

  it("suggests auto for an ask rule once you follow every advice", () => {
    const asked = (followedAdvice: boolean) =>
      call({
        decision: "allow",
        source: "manual",
        rules: [{ surface: "tools", pattern: "deploy", action: "ask", origin: "global" }],
        manual: { choice: "once", followedAdvice },
      });
    const streak = Array.from({ length: FOLLOWED_IN_A_ROW }, () => asked(true));
    expect(suggestChanges([asked(false), ...streak])).toMatchObject([{ offer: { pattern: "deploy" }, action: "auto" }]);
    expect(suggestChanges([...streak, asked(false)])).toEqual([]);
  });
});
