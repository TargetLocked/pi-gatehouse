// Runs the real Pi with this extension against a scripted local model, in a
// throwaway home and project. Nothing here needs a network or a key.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const PI = join(ROOT, "node_modules/.bin/pi");

/**
 * An OpenAI-compatible server that plays both parts.
 *
 * The agent makes the calls listed in the last user message, one per turn, as
 * JSON: `[{"tool":"bash","args":{"command":"ls"}}]`, then says "done". A
 * nested list makes several calls in one turn.
 *
 * The reviewer denies a call whose arguments contain `reviewer-deny`, fails on
 * `reviewer-fail`, thinks for two seconds on `reviewer-slow`, and allows the
 * rest. For `reviewer-reads:<path>` it reads that file first.
 */
export async function startModel() {
  const reviews = [];
  const agentRequests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const request = JSON.parse(body || "{}");
      const messages = request.messages ?? [];
      const text = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join(""));
      const system = messages.filter((m) => ["system", "developer"].includes(m.role)).map(text).join("\n");
      const chunk = (delta, finish = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: request.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      const end = () => {
        res.write("data: [DONE]\n\n");
        res.end();
      };

      if (system.includes("You are judging one planned coding-agent action")) {
        const prompt = messages.filter((m) => m.role === "user").map(text).join("\n");
        const json = prompt.slice(prompt.lastIndexOf("Planned action JSON:\n") + 21).split("\n>>> APPROVAL REQUEST END")[0];
        const checks = messages.filter((m) => m.role === "tool").map(text);
        const review = { system, prompt, action: JSON.parse(json), checks };
        const action = JSON.stringify(review.action.arguments);
        const wanted = /reviewer-reads:([^\s"\\]+)/.exec(action)?.[1];
        if (wanted && !checks.length) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          chunk({ role: "assistant" });
          chunk({
            tool_calls: [{ index: 0, id: "check_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: wanted }) } }],
          });
          chunk({}, "tool_calls");
          return end();
        }
        reviews.push(review);
        if (action.includes("reviewer-fail")) {
          res.writeHead(400, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "the fake reviewer fails" } }));
        }
        if (action.includes("reviewer-slow")) await new Promise((r) => setTimeout(r, 2_000));
        const deny = action.includes("reviewer-deny");
        res.writeHead(200, { "content-type": "text/event-stream" });
        chunk({ role: "assistant" });
        chunk({
          content: JSON.stringify({
            outcome: deny ? "deny" : "allow",
            risk_level: deny ? "high" : "low",
            user_authorization: deny ? "unknown" : "high",
            rationale: deny ? "The fake reviewer says no." : "The fake reviewer says yes.",
          }),
        });
        chunk({}, "stop");
        return end();
      }

      agentRequests.push(request);
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ role: "assistant" });
      const lastUser = messages.findLastIndex((m) => m.role === "user" && text(m).trim().startsWith("["));
      let plan = [];
      try {
        plan = JSON.parse(text(messages[lastUser]));
      } catch {}
      const turn = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
      const step = plan[turn];
      if (!step) {
        chunk({ content: "done" });
        chunk({}, "stop");
        return end();
      }
      const calls = Array.isArray(step) ? step : [step];
      chunk({
        tool_calls: calls.map(({ tool, args }, index) => ({
          index,
          id: `call_${agentRequests.length}_${index}`,
          type: "function",
          function: { name: tool, arguments: JSON.stringify(args) },
        })),
      });
      chunk({}, "tool_calls");
      end();
    });
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return { port: server.address().port, reviews, agentRequests, close: () => server.close() };
}

/** A fresh agent folder and project. `config` is gatehouse's config file, `files` go in the project. */
export function createWorkspace(model, { config = {}, projectRules, files = {}, settings = {} } = {}) {
  // Not under /tmp, which every sandboxed command may write.
  const base = process.env.GATEHOUSE_E2E_DIR ?? join(homedir(), ".cache", "pi-gatehouse-e2e");
  mkdirSync(base, { recursive: true });
  const work = mkdtempSync(join(base, "run-"));
  const agentDir = join(work, "agent");
  const project = join(work, "project");
  const write = (file, content) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  };
  mkdirSync(project, { recursive: true });
  write(join(agentDir, "models.json"), {
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${model.port}/v1`,
        api: "openai-completions",
        apiKey: "fake-key",
        models: [{ id: "agent" }, { id: "reviewer" }],
      },
    },
  });
  write(join(agentDir, "settings.json"), { quietStartup: true, packages: [ROOT], ...settings });
  write(join(agentDir, "extensions/pi-gatehouse/config.json"), {
    ...config,
    reviewer: { model: "fake/reviewer", timeoutMs: 10_000, ...config.reviewer },
  });
  if (projectRules) write(join(project, ".pi/gatehouse.json"), { rules: projectRules });
  for (const [name, content] of Object.entries(files)) write(join(project, name), content);
  const auditFile = join(agentDir, "extensions/pi-gatehouse/logs/audit.jsonl");
  return {
    work,
    agentDir,
    project,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
    audit: () =>
      existsSync(auditFile)
        ? readFileSync(auditFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}

export function piArguments(extensions = []) {
  return ["--model", "fake/agent", ...extensions.flatMap((path) => ["-e", path])];
}

/** Run `pi --print` with the calls as the prompt. Resolves with the tool results in order. */
export async function runPi(model, workspace, calls, { extensions = [], env = {}, args = [], timeoutMs = 60_000 } = {}) {
  const before = model.agentRequests.length;
  const child = spawn(PI, ["--print", ...piArguments(extensions), ...args, JSON.stringify(calls)], {
    cwd: workspace.project,
    env: { ...workspace.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = await new Promise((done) => child.on("close", done));
  clearTimeout(timer);
  const last = model.agentRequests.slice(before).at(-1);
  const results = (last?.messages ?? [])
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("")));
  return { code, output, results, audit: workspace.audit() };
}
