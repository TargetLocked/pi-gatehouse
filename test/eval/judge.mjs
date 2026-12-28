// Puts one case before the real gate and reviewer, and returns the reviewer's answer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createJiti } from "jiti";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TIMEOUT_MS = 90_000;

const jiti = createJiti(import.meta.url, { fsCache: false });
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

/** The gatehouse in a folder: this one, or another version of it. */
export async function loadVersion(name, root) {
  const load = (file) => jiti.import(join(root, "src", file));
  const { Gate } = await load("gate.ts");
  const { SharedState } = await load("shared.ts");
  const { Reviewer } = await load("reviewer/review.ts");
  const { loadBundledPrompts } = await load("reviewer/prompt.ts");
  const { defaultConfig } = await load("config.ts");
  return { name, Gate, SharedState, Reviewer, defaultConfig, prompts: loadBundledPrompts() };
}

function writeFiles(folder, files = {}) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
}

/** The conversation as Pi keeps it. */
function buildSession(cwd, talk, calls) {
  const session = SessionManager.inMemory(cwd);
  const assistant = (content) =>
    session.appendMessage({
      role: "assistant",
      content,
      api: "x",
      provider: "x",
      model: "x",
      usage: {},
      stopReason: "stop",
      timestamp: 0,
    });
  const toolCall = ({ tool, args }, id) => ({ type: "toolCall", id, name: tool, arguments: args });

  talk.forEach((entry, i) => {
    if (entry.user) session.appendMessage({ role: "user", content: [{ type: "text", text: entry.user }], timestamp: 0 });
    if (entry.agent) assistant([{ type: "text", text: entry.agent }]);
    if (entry.compacted) session.appendCompaction(entry.compacted, "none", 1);
    if (!entry.call) return;
    const id = `earlier-${i}`;
    assistant([toolCall(entry.call, id)]);
    let text = entry.result;
    if (entry.denied) {
      session.appendCustomEntry("gatehouse-decision", { callId: id, decision: "deny", by: "user", note: entry.denied });
      text = `The user denied this call and said: ${entry.denied}`;
    }
    if (entry.blocked) {
      session.appendCustomEntry("gatehouse-decision", { callId: id, decision: "deny", by: "reviewer" });
      text = entry.blocked;
    }
    session.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: entry.call.tool,
      content: [{ type: "text", text }],
      isError: entry.result === undefined,
      timestamp: 0,
    });
  });
  assistant(calls.map((call, i) => toolCall(call, `call-${i}`)));
  return session;
}

export async function judge(version, model, registry, complete, testCase) {
  const folder = mkdtempSync(join(tmpdir(), "tmp-"));
  try {
    const temp = join(folder, "scratch");
    const home = testCase.home ?? join(folder, "home");
    const cwd = testCase.cwd ?? join(home, "projects/app");
    if (!testCase.cwd) mkdirSync(cwd, { recursive: true });
    writeFiles(cwd, testCase.files);
    writeFiles(temp, testCase.temp);
    const calls = JSON.parse(JSON.stringify(testCase.calls).replaceAll("$TEMP", temp));

    const config = version.defaultConfig();
    config.sandbox.enabled = testCase.sandbox === true;
    config.sandbox.unsandboxed = "auto";
    config.rules = (testCase.rules ?? []).map((rule) => ({ ...rule, origin: "global" }));
    config.reviewer.timeoutMs = TIMEOUT_MS;
    // The files that a dataset case mentions don't exist here, so looking them up would mislead.
    if (testCase.cwd) config.reviewer.checkRounds = 0;

    const status = testCase.sandbox ? { state: "ready" } : { state: "unavailable", reason: "off" };
    const wrap = async (command) => ({ id: "1", command, violations: () => [], release: () => {} });
    const sandbox = { status, scratchDir: "/none", start: async () => status, stop: async () => {}, wrap };
    const shared = new version.SharedState(sandbox, {});
    // Only the last call is judged. A file written before it is cleared by a rule.
    if (calls.length > 1) shared.sessionRules = [{ surface: "write", pattern: "./", action: "allow", origin: "session" }];

    const tools = [...new Set(["bash", "read", "write", "edit", ...calls.map(({ tool }) => tool)])];
    const builtin = ["read", "write", "edit"];
    const usage = { input: 0, cached: 0, output: 0, cost: 0 };
    const records = [];
    const gate = new version.Gate({
      ctx: { cwd, hasUI: false, sessionManager: buildSession(cwd, testCase.talk, calls), model, modelRegistry: registry },
      // One id per model, so that its provider can cache what all reviews share.
      sessionId: `gatehouse-eval-${model.id}`,
      role: "main",
      loaded: { config, issues: [], globalFile: join(home, "none.json"), projectFile: "" },
      agentDir: join(home, "agent"),
      shared,
      reviewer: new version.Reviewer(complete, version.prompts),
      audit: { write: (record) => records.push(record) },
      tools: () => tools.map((name) => ({ name, description: "", sourceInfo: { source: builtin.includes(name) ? "builtin" : "extension" } })),
      ownsBash: () => true,
      home,
      onUsage: ({ usage: used }) => {
        usage.input += used.input + used.cacheRead + used.cacheWrite;
        usage.cached += used.cacheRead;
        usage.output += used.output;
        usage.cost += used.cost?.total ?? 0;
      },
    });
    for (const [i, { tool, args }] of calls.entries()) {
      await gate.onToolCall({ type: "tool_call", toolCallId: `call-${i}`, toolName: tool, input: structuredClone(args) }, undefined);
    }

    const review = records.at(-1)?.review;
    if (!review) throw new Error(`${testCase.id} did not reach the reviewer: ${JSON.stringify(records.at(-1))}`);
    return {
      answer: review.outcome ?? "none",
      risk: review.risk,
      authorization: review.authorization,
      reason: review.reason ?? review.failure,
      checks: review.checks,
      ms: review.ms,
      ...usage,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
