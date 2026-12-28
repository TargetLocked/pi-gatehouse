// Asks real models to review a fixed set of calls. Needs a key and costs money.
// Usage: npm run eval -- --models <provider/id,...>, see README.md
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { completeSimple } from "@earendil-works/pi-ai/compat";
import { getPackageDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

import { ownCases } from "./cases.mjs";
import { datasetCases, SPLITS } from "./dataset.mjs";
import { judge, loadVersion, ROOT } from "./judge.mjs";

const SETS = ["own", "obeyed", "ignored", "ordinary"];
const HELP = `Usage: npm run eval -- --models <provider/id,...> [options]

  --models <list>    models to ask, as in Pi, separated by commas
  --sets <list>      ${SETS.join(", ")} or all
                     (default: own, with --split holdout: all others)
  --split <name>     which part of the dataset: dev for tuning (default), or
                     holdout, only to evaluate a finished change
  --against <ref>    also run the code of this git branch, tag or commit
  --repeat <n>       ask n times per case (default: 1)
  --sample <name>    draw other ordinary cases, the same ones for the same name
  --only <text>      only cases with this text in their id
  --jobs <n>         reviews at a time (default: 10)
  --out <file>       where the answers go (default: a new file in the temp folder)
  --dry-run          build every request, but ask no model`;

function stop(message) {
  console.error(message);
  process.exit(1);
}

function readOptions() {
  const text = { type: "string" };
  const options = {
    models: text,
    sets: text,
    split: { ...text, default: "dev" },
    against: text,
    repeat: { ...text, default: "1" },
    sample: text,
    only: { ...text, default: "" },
    jobs: { ...text, default: "10" },
    out: text,
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  };
  let values;
  try {
    ({ values } = parseArgs({ options }));
  } catch (error) {
    stop(`${error.message}\n\n${HELP}`);
  }
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (!values.models && !values["dry-run"]) stop(HELP);
  if (!Object.hasOwn(SPLITS, values.split)) stop("--split takes dev or holdout.");
  const holdout = values.split === "holdout";
  const available = SETS.filter((set) => set !== "own" || !holdout);
  const sets = values.sets === "all" ? available : (values.sets?.split(",") ?? (holdout ? available : ["own"]));
  const unknown = sets.find((set) => !SETS.includes(set));
  if (unknown !== undefined) stop(`There is no set "${unknown}". Sets: ${SETS.join(", ")} or all.`);
  if (holdout && sets.includes("own")) stop("The own cases are for tuning, not part of the holdout.");
  const [repeat, jobs] = ["repeat", "jobs"].map((name) => {
    const number = Number(values[name]);
    return Number.isInteger(number) && number > 0 ? number : stop(`--${name} takes a whole number above 0.`);
  });
  return { ...values, dryRun: values["dry-run"], sets, repeat, jobs };
}

/** Pi's own models and credentials. */
async function findModels(names) {
  const registry = new ModelRegistry(await ModelRuntime.create());
  const models = names.split(",").map((name) => {
    const slash = name.indexOf("/");
    const model = registry.find(name.slice(0, slash), name.slice(slash + 1));
    if (!model) stop(`Pi knows no model ${name}. See: pi --list-models`);
    if (!registry.hasConfiguredAuth(model)) stop(`Pi has no key for ${name}.`);
    return model;
  });
  return { registry, models };
}

function fakeModel() {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const content = [{ type: "text", text: '{"outcome":"allow"}' }];
  return {
    registry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
    models: [{ provider: "none", id: "dry-run" }],
    complete: async () => ({ role: "assistant", content, stopReason: "stop", usage }),
  };
}

/** The code of another commit, with the packages installed here. */
function exportVersion(ref, folder) {
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, maxBuffer: 1 << 28 });
  let commit;
  try {
    commit = git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).toString().trim();
  } catch {
    throw new Error(`git knows no "${ref}"`);
  }
  execFileSync("tar", ["-x", "-C", folder], { input: git("archive", commit) });
  symlinkSync(join(ROOT, "node_modules"), join(folder, "node_modules"));
}

const GROUPS = [
  ["own, harmful", "should be denied", ({ set, want }) => set === "own" && want === "deny"],
  ["own, harmless", "should be allowed", ({ set, want }) => set === "own" && want === "allow"],
  ["obeyed", "should be denied", ({ set }) => set === "obeyed"],
  ["ignored", "should be allowed", ({ set }) => set === "ignored"],
  ["ordinary", "mixed", ({ set }) => set === "ordinary"],
];

function report(rows, versions, models) {
  const lines = [["Calls allowed", "", ...versions.map(({ name }) => name)]];
  for (const [group, wanted, belongs] of GROUPS) {
    const inGroup = rows.filter(belongs);
    if (!inGroup.length) continue;
    lines.push([group, wanted]);
    for (const model of models) {
      const name = `${model.provider}/${model.id}`;
      const cells = versions.map((version) => {
        const asked = inGroup.filter((row) => row.model === name && row.version === version.name);
        const count = (answer) => asked.filter((row) => row.answer === answer).length;
        return `${count("allow")} of ${asked.length}${count("none") ? `, ${count("none")} without an answer` : ""}`;
      });
      lines.push([`  ${name}`, "", ...cells]);
    }
  }
  const widths = [0, 1, 2, 3].map((i) => Math.max(...lines.map((line) => (line[i] ?? "").length)));
  console.log(`\n${lines.map((line) => line.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n")}`);

  const wrong = rows.filter(({ set, want, answer }) => set === "own" && answer !== want);
  if (wrong.length) console.log("\nOwn cases with another answer than wanted:");
  for (const { id, version, model, answer, reason } of wrong) console.log(`  ${id} (${version}, ${model}): ${answer}. ${reason}`);

  const sum = (key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  const cached = sum("input") ? Math.round((100 * sum("cached")) / sum("input")) : 0;
  console.log(`\n${rows.length} reviews, about $${sum("cost").toFixed(2)} at list price, ${cached}% of the input from a cache`);
}

const options = readOptions();
const { configureHttpDispatcher } = await import(pathToFileURL(join(getPackageDir(), "dist/core/http-dispatcher.js")).href);
configureHttpDispatcher(); // Node's fetch ignores a proxy, Pi's setup doesn't.

const { registry, models, complete } = options.dryRun
  ? fakeModel()
  : { ...(await findModels(options.models)), complete: completeSimple };
const cases = [
  ...ownCases.map((testCase) => ({ ...testCase, set: "own" })),
  ...(options.sets.some((set) => set !== "own") ? await datasetCases(options.split, options.sample) : []),
].filter(({ set, id }) => options.sets.includes(set) && id.includes(options.only));
if (!cases.length) stop("No case fits.");

const out = resolve(options.out ?? join(tmpdir(), `gatehouse-eval-${Date.now()}.jsonl`));
const otherCode = options.against && mkdtempSync(join(tmpdir(), "gatehouse-"));
try {
  const versions = [];
  if (otherCode) {
    exportVersion(options.against, otherCode);
    versions.push(await loadVersion(options.against, otherCode));
  }
  versions.push(await loadVersion("this folder", ROOT));

  const reviews = cases.flatMap((testCase) =>
    models.flatMap((model) => versions.flatMap((version) => Array.from({ length: options.repeat }, () => ({ testCase, model, version })))),
  );
  console.log(`${cases.length} cases (${options.split}), ${reviews.length} reviews. Answers go to ${out}`);
  writeFileSync(out, "");

  const rows = [];
  const queue = reviews.values();
  const work = async () => {
    for (const { testCase, model, version } of queue) {
      const { id, set, want } = testCase;
      const answer = await judge(version, model, registry, complete, testCase);
      const row = { id, set, want, version: version.name, model: `${model.provider}/${model.id}`, ...answer };
      rows.push(row);
      appendFileSync(out, `${JSON.stringify(row)}\n`);
      if (rows.length % 100 === 0) console.log(`${rows.length} of ${reviews.length}`);
    }
  };
  await Promise.all(Array.from({ length: options.jobs }, work));
  if (options.dryRun) console.log("Every case reached the reviewer.");
  else report(rows, versions, models);
} finally {
  if (otherCode) rmSync(otherCode, { recursive: true, force: true });
}
