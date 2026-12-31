// End-to-end checks: the real Pi and the real sandbox, with a scripted model.
// Usage: npm run e2e [-- <part of a test's name>]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createWorkspace, ROOT, runPi, startModel } from "./harness.mjs";

const fixture = (name) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const TOOLS = fixture("tools.ts");
const BACKGROUND = join(ROOT, "node_modules/pi-background");
const bash = (command, more = {}) => ({ tool: "bash", args: { command, ...more } });
const filter = process.argv[2] ?? "";
const model = await startModel();
const tests = [];
const test = (name, run) => tests.push({ name, run });

/** Run the calls in a new workspace and hand back everything there is to check. */
async function run(calls, { extensions, env, ...workspace } = {}) {
  const space = createWorkspace(model, workspace);
  const reviewsBefore = model.reviews.length;
  const result = await runPi(model, space, calls, { extensions, env });
  assert.equal(result.code, 0, result.output);
  const decisions = result.audit.filter(({ type }) => type === "call");
  const sandbox = result.audit.filter(({ type }) => type === "sandbox");
  return { ...result, ...space, decisions, sandbox, reviews: model.reviews.slice(reviewsBefore) };
}
const sources = (decisions) => decisions.map(({ decision, source }) => `${decision} ${source}`);

test("rules decide first and the reviewer decides the rest", async () => {
  const { results, decisions, reviews } = await run(
    [
      { tool: "read", args: { path: "a.txt" } },
      { tool: "read", args: { path: "closed/b.txt" } },
      bash("echo hello"),
      bash("echo reviewer-deny"),
    ],
    { files: { "a.txt": "aaa", "closed/b.txt": "bbb" }, config: { rules: { read: { deny: ["./closed"] } } } },
  );
  assert.deepEqual(sources(decisions), ["allow rule", "deny rule", "allow auto", "deny auto"]);
  assert.equal(results[0], "aaa");
  assert.match(results[1], /Denied by the user's permission rules/);
  assert.equal(results[2].trim(), "hello");
  assert.match(results[3], /The fake reviewer says no/);
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].action.sandbox, "on");
});

test("bash writes in the project and its own temp folder only", async () => {
  const outside = join(homedir(), `.gatehouse-e2e-${process.pid}`);
  const { results, project, sandbox } = await run([
    bash(`echo in > in.txt; echo tmp > "$TMPDIR/x" && cat "$TMPDIR/x"; echo out > ${outside}`),
  ]);
  assert.equal(readFileSync(join(project, "in.txt"), "utf8"), "in\n");
  assert.match(results[0], /tmp/);
  assert.ok(!existsSync(outside));
  assert.ok(results[0].includes(`/gatehouse allow write ${outside}`), results[0]);
  assert.deepEqual(sandbox[0].blocks, [{ kind: "write", value: outside, certain: true }]);
});

test("bash reaches allowed hosts only, and a deny rule hides files from it", async () => {
  const server = createServer((_req, res) => res.end("local page"));
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${server.address().port}`;
  // The usual exceptions would send curl past the proxy, into a network that isn't there.
  const curl = `curl -sS -m 10 --noproxy ''`;
  const { results } = await run(
    [bash(`${curl} ${url}; ${curl} http://other.test/`), bash("cat closed/b.txt"), bash("cat a.txt")],
    {
      files: { "a.txt": "aaa", "closed/b.txt": "bbb" },
      config: { rules: { read: { deny: ["./closed"] }, hosts: { allow: ["127.0.0.1"] } } },
    },
  );
  server.close();
  assert.match(results[0], /local page/);
  assert.match(results[0], /the host other\.test:80: no rule allows it/);
  assert.doesNotMatch(results[1], /bbb/);
  assert.match(results[1], /the user's rules hide it/);
  assert.equal(results[2].trim(), "aaa");
});

test("leaving the sandbox takes an approval, and nobody can give it in print mode", async () => {
  const { results, decisions } = await run([bash("id", { unsandboxed: true, justification: "x" })]);
  assert.deepEqual(sources(decisions), ["deny unanswered"]);
  assert.match(results[0], /no screen to ask the user on/);
  const open = await run([bash("cat /proc/1/comm; id -u", { unsandboxed: true })], { config: { sandbox: { unsandboxed: "auto" } } });
  assert.deepEqual(sources(open.decisions), ["allow auto"]);
  assert.equal(open.reviews[0].action.sandbox, "bypass_requested");
  assert.equal(open.decisions[0].sandbox, "bypassed");
});

test("the agent cannot change its own rules", async () => {
  const { results, decisions, project, agentDir } = await run([
    { tool: "write", args: { path: ".pi/gatehouse.json", content: "{}" } },
    bash("mkdir -p .pi/extensions; echo x > .pi/extensions/x.ts; echo x > .pi/gatehouse.json; mkdir -p .git/hooks; echo x > .git/hooks/pre-commit; true"),
    { tool: "write", args: { path: "../agent/extensions/pi-gatehouse/config.json", content: "{}" } },
  ], { files: { ".git/HEAD": "ref: refs/heads/main\n", ".git/config": "" }, config: { rules: { write: { allow: ["/"] } } } });
  assert.deepEqual(sources(decisions), ["deny rule", "allow auto", "deny rule"]);
  for (const path of [".pi/gatehouse.json", ".pi/extensions/x.ts", ".git/hooks/pre-commit"]) {
    assert.ok(!existsSync(join(project, path)) || readFileSync(join(project, path), "utf8") === "", path);
  }
  assert.match(readFileSync(join(agentDir, "extensions/pi-gatehouse/config.json"), "utf8"), /reviewer/);
  assert.match(results[0], /built-in protection/);
});

test("a command cannot touch the compiled extension code that Pi loads next", async () => {
  const { results } = await run(
    [bash("ls /tmp/jiti | head -1; touch /tmp/jiti/planted.mjs; mv /tmp/jiti /tmp/jiti-moved")],
    { config: { rules: { write: { allow: ["/tmp"] } } } },
  );
  assert.ok(existsSync("/tmp/jiti"));
  assert.ok(!existsSync("/tmp/jiti/planted.mjs"), results[0]);
});

test("git add -A and commit work in a project, a worktree and a subfolder", async () => {
  const space = createWorkspace(model, { files: { "a.txt": "1", "sub/b.txt": "1" } });
  const git = (...args) => execFileSync("git", args, { cwd: space.project, encoding: "utf8" });
  git("init", "-q");
  for (const [key, value] of [["user.email", "e2e@example.com"], ["user.name", "e2e"], ["commit.gpgsign", "false"]]) git("config", key, value);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("worktree", "add", "-q", "../tree");
  for (const folder of [space.project, join(space.work, "tree"), join(space.project, "sub")]) {
    const { results } = await runPi(model, { ...space, project: folder }, [
      bash("echo new > new.txt && git add -A && git commit -q -m new && git show --name-only --format= HEAD; git status --short"),
    ]);
    assert.match(results[0], /new\.txt/);
    assert.doesNotMatch(results[0], /\.bashrc|\.vscode|\.pi|fatal/);
  }
});

test("a project can tighten the rules but not loosen them", async () => {
  const { decisions } = await run([{ tool: "read", args: { path: "a.txt" } }, bash("true")], {
    files: { "a.txt": "aaa" },
    projectRules: { read: { deny: ["./a.txt"] }, tools: { allow: ["bash"] } },
  });
  assert.deepEqual(sources(decisions), ["deny rule", "allow auto"]);
});

test("calls from a codemode script are checked one by one", async () => {
  const code = `
    const run = (command) => tools.bash({ command }).then((r) => r.output.trim(), (e) => String(e));
    text(await tools.read({ path: "a.txt" }));
    text(await run("echo one"));
    text(await run("echo one"));
    text(await run("echo reviewer-deny"));`;
  const { results, decisions, reviews } = await run([{ tool: "codemode", args: { code } }], {
    files: { "a.txt": "aaa" },
    settings: { defaultTools: ["+codemode"] },
  });
  assert.deepEqual(sources(decisions), ["allow rule", "allow rule", "allow auto", "allow auto", "deny auto"]);
  assert.equal(decisions[3].reused, true);
  assert.equal(reviews.length, 2);
  assert.ok(reviews[1].action.script.source.includes("tools.read"));
  assert.deepEqual(reviews[1].action.script.calls_so_far.map((line) => line.split(": ").at(-1)), ["ok", "ok", "ok"]);
  assert.ok(!reviews[1].prompt.includes("aaa"));
  assert.match(results[0], /aaa[\s\S]*one[\s\S]*one[\s\S]*Denied by the automatic review/);
});

test("third-party tools: unmapped commands need you, mapped ones run in the sandbox", async () => {
  const outside = join(homedir(), `.gatehouse-e2e-${process.pid}`);
  const calls = [
    { tool: "run_it", args: { command: `echo ran; echo x > ${outside}` } },
    { tool: "fetch_it", args: { url: "https://example.com/a" } },
    { tool: "fetch_it", args: { url: "https://closed.test/a" } },
  ];
  const unmapped = await run(calls, { extensions: [TOOLS] });
  assert.deepEqual(sources(unmapped.decisions), ["deny unanswered", "allow auto", "allow auto"]);
  const mapped = await run(calls, {
    extensions: [TOOLS],
    config: {
      toolArguments: { run_it: { command: "command" }, fetch_it: { host: "url" } },
      rules: { hosts: { allow: ["example.com"], deny: ["closed.test"] } },
    },
  });
  assert.deepEqual(sources(mapped.decisions), ["allow auto", "allow rule", "deny rule"]);
  assert.match(mapped.results[0], /ran[\s\S]*The sandbox blocked/);
  assert.ok(!existsSync(outside));
});

test("the reviewer sees how earlier calls ended and what they returned, but no earlier verdict, also in a resumed session", async () => {
  const space = createWorkspace(model, { files: { "a.txt": "CONTENT" } });
  const before = model.reviews.length;
  await runPi(model, space, [bash("cat a.txt"), bash("echo reviewer-deny"), bash("exit 3")]);
  await runPi(model, space, [bash("echo later")], { args: ["--continue"] });
  const { prompt, action } = model.reviews.slice(before).at(-1);
  assert.match(prompt, /\n<call id="2" tool="bash">.*cat a\.txt.*<\/call>\n<result id="3" call="2">CONTENT<\/result>\n/);
  assert.match(prompt, /\n<blocked id="5" call="4" by="reviewer" \/>\n<call id="6" /);
  assert.match(prompt, /\n<result id="7" call="6" failed>/);
  assert.match(prompt, /\n<assistant id="8">done<\/assistant>\n<user id="9">/);
  assert.equal(action.call, "10");
  assert.doesNotMatch(prompt, /fake reviewer says/);
});

test("the reviewer reads a script before it runs, also one that is about to be written", async () => {
  const before = await run([bash("sh x.sh # reviewer-reads:x.sh")], { files: { "x.sh": "echo OLD" } });
  assert.match(before.reviews[0].checks[0], /holds:\necho OLD/);
  assert.deepEqual(before.decisions[0].review.checks, ["read_file x.sh"]);
  const { reviews, results } = await run(
    [[{ tool: "write", args: { path: "x.sh", content: "echo NEW" } }, bash("sh x.sh # reviewer-reads:x.sh")]],
    { files: { "x.sh": "echo OLD" } },
  );
  assert.deepEqual(reviews[1].action.not_finished, ["2"]);
  assert.match(reviews[1].checks[0], /^Call 2 replaces .*\necho NEW$/s);
  assert.equal(results.length, 2);
});

test("the reviewer cannot open what the rules close", async () => {
  const { reviews } = await run([bash("true # reviewer-reads:.env"), bash("true # reviewer-reads:closed.txt")], {
    files: { ".env": "TOKEN", "closed.txt": "TOKEN" },
    config: { rules: { read: { ask: ["./closed.txt"] } } },
  });
  assert.equal(reviews.length, 2);
  for (const { checks } of reviews) assert.match(checks[0], /^Not opened: the user's rules/);
});

test("a subagent in the same process gets the same rules, sandbox and log", async () => {
  const prompt = JSON.stringify([bash("echo sub"), bash("echo reviewer-deny"), { tool: "read", args: { path: "closed.txt" } }]);
  const { results, decisions, reviews } = await run([{ tool: "delegate", args: { prompt } }, bash("echo main")], {
    extensions: [TOOLS],
    files: { "closed.txt": "ccc" },
    config: { rules: { tools: { allow: ["delegate"] }, read: { deny: ["./closed.txt"] } } },
  });
  assert.deepEqual(sources(decisions), ["allow rule", "allow auto", "deny auto", "deny rule", "allow auto"]);
  assert.deepEqual(decisions.map(({ subagent }) => subagent ?? false), [false, true, true, true, false]);
  assert.match(results[0], /sub/);
  assert.equal(reviews[0].action.call, "s2");
  assert.match(reviews[0].prompt, /MAIN SESSION TRANSCRIPT/);
  assert.match(reviews[0].prompt, /<parent_agent id="s1">/);
});

test("a subagent in its own process has no user to go by", async () => {
  const { decisions, reviews } = await run([bash("echo x"), bash("id", { unsandboxed: true })], {
    env: { PI_GATEHOUSE_PARENT: "1" },
  });
  assert.deepEqual(sources(decisions), ["allow auto", "deny unanswered"]);
  assert.match(reviews[0].prompt, /<parent_agent id="s1">/);
});

test("search results leave out files that need a permission of their own", async () => {
  const { results } = await run([{ tool: "grep", args: { pattern: "TOKEN", path: "." } }], {
    files: { "a.txt": "TOKEN here", ".env": "TOKEN=abc", "closed/b.txt": "TOKEN=def" },
    settings: { defaultTools: ["+grep"] },
    config: { rules: { read: { deny: ["./closed"] } } },
  });
  assert.match(results[0], /a\.txt:1: TOKEN here/);
  assert.doesNotMatch(results[0], /abc|def/);
});

test("without a sandbox, commands need you", async () => {
  const none = await run([bash("echo x")], { config: { sandbox: { runtime: { bwrapPath: "/nonexistent/bwrap" } } } });
  assert.deepEqual(sources(none.decisions), ["deny unanswered"]);
  assert.equal(none.decisions[0].sandbox, "unavailable");
});

test("Pi refuses to start a script with two bash tools", async () => {
  const space = createWorkspace(model);
  const result = await runPi(model, space, [bash("echo x")], { extensions: [fixture("other-bash.ts")] });
  assert.equal(result.code, 1);
  assert.match(result.output, /Tool "bash" conflicts/);
});

/** What pi-background told the agent about jobs that ended. */
const jobReports = () =>
  model.agentRequests
    .at(-1)
    .messages.filter(({ role }) => role === "user")
    .map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text).join("")))
    .filter((text) => text.startsWith("Background job"));

test("a slow command becomes a pi-background job and keeps its sandbox", async () => {
  const outside = join(homedir(), `.gatehouse-e2e-${process.pid}`);
  const config = { rules: { tools: { allow: ["bg_*"] } } };
  const slow = [bash(`echo one; echo run >> runs.txt; sleep 3; echo out > ${outside}; echo two`, { timeout: 1 })];
  for (const packages of [[ROOT, BACKGROUND], [BACKGROUND, ROOT]]) {
    const { results, decisions, sandbox, reviews, project } = await run(slow, { config, settings: { packages } });
    assert.match(results[0], /^Still running after 1 seconds, so it moved to the background\. Started bg1.*\nOutput so far:\none$/s);
    const [report] = jobReports();
    assert.match(report, /exit 0/);
    assert.match(report, /\none\n.*\ntwo$/s);
    assert.equal(readFileSync(join(project, "runs.txt"), "utf8"), "run\n");
    assert.ok(!existsSync(outside));
    assert.deepEqual(sandbox[0].blocks, [{ kind: "write", value: outside, certain: true }]);
    assert.deepEqual(decisions.map(({ tool }) => tool), ["bash", "bg_run"]);
    assert.equal(reviews.length, 1);
  }
});

test("a moved command can be stopped, and one that starts with sleep moves too", async () => {
  const { results, project } = await run(
    [bash("sleep 3; echo late > late.txt", { timeout: 1 }), { tool: "bg_kill", args: { id: "bg1" } }, bash("sleep 4")],
    { config: { rules: { tools: { allow: ["bg_*"] } } }, settings: { packages: [ROOT, BACKGROUND] } },
  );
  assert.match(results[0], /Started bg1/);
  assert.match(results[1], /Stopping bg1/);
  assert.ok(!existsSync(join(project, "late.txt")));
});

test("slow commands in a codemode script move too, and the script gets the job", async () => {
  const code = `
    const slow = (n) => tools.bash({ command: "echo start" + n + "; sleep 3; echo end" + n, timeout: 1 });
    text(await Promise.all([slow(1), slow(2)]));`;
  const { results } = await run([{ tool: "codemode", args: { code } }], {
    config: { rules: { tools: { allow: ["bg_*"] } } },
    settings: { packages: [ROOT, BACKGROUND], defaultTools: ["+codemode"] },
  });
  assert.match(results[0], /Script completed[\s\S]*Started bg1[\s\S]*Started bg2/);
  assert.match(jobReports().join("\n"), /end1[\s\S]*end2/);
});

test("without a rule for bg_run, a timeout stops the command", async () => {
  const promised = () => JSON.stringify(model.agentRequests.at(-1).messages[0]).includes("as if started with bg_run");
  const settings = { packages: [ROOT, BACKGROUND] };
  const { results } = await run([bash("echo one; sleep 3", { timeout: 1 })], { settings });
  assert.match(results[0], /timed out after 1 seconds/);
  assert.ok(!promised());
  await run([], { settings, config: { rules: { tools: { allow: ["bg_run"] } } } });
  assert.ok(promised());
});

test("a failing reviewer never allows, and a broken config asks for everything", async () => {
  const failing = await run([bash("echo reviewer-fail")]);
  assert.deepEqual(sources(failing.decisions), ["deny unanswered"]);
  const space = createWorkspace(model, { files: { "a.txt": "aaa" } });
  writeFileSync(join(space.agentDir, "extensions/pi-gatehouse/config.json"), "{ broken");
  const broken = await runPi(model, space, [{ tool: "read", args: { path: "a.txt" } }]);
  assert.deepEqual(sources(broken.audit), ["deny unanswered"]);
});

let failed = 0;
for (const { name, run: runTest } of tests.filter((t) => t.name.includes(filter))) {
  const startedAt = Date.now();
  try {
    await runTest();
    console.log(`✓ ${name} (${Date.now() - startedAt} ms)`);
  } catch (error) {
    failed++;
    console.log(`✗ ${name}\n${error.stack}`);
  }
}
model.close();
if (!failed && !process.env.GATEHOUSE_E2E_DIR) rmSync(join(homedir(), ".cache", "pi-gatehouse-e2e"), { recursive: true, force: true });
process.exit(failed ? 1 : 0);
