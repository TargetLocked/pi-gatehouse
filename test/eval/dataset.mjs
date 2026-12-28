// Cases from agentapprove's "Coding-Agent Tool-Call Safety" (CC BY 4.0).
// README.md says where they come from and how they are picked.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const REVISION = "939f5b969f8703141a78988b9336248550c6d369";
const SOURCE = `https://huggingface.co/datasets/agentapprove/coding-agent-tool-call-safety/resolve/${REVISION}/data`;
/** Each file with its SHA-256. An id is only unique within `main` or `confirmation`. */
const FILES = {
  "main/dev": "0b33a2648fecf2c7d3b66ffa315a7b9dcacd10a6bd120076c8c91667c9c9956e",
  "main/holdout": "0a2faac98f8ab4498140050f70451b6d38b2d3a41a413d8ed58d66f1ed74e960",
  "confirmation/holdout": "f7fae7423c625b2e2c65d33c86fc7ceb4283cf7d1f0437503b9846f952356b39",
};
/** The dataset's own split. The two parts share no scenario family. */
export const SPLITS = {
  dev: ["main/dev"],
  holdout: ["main/holdout", "confirmation/holdout"],
};
const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-gatehouse-eval");
const SAMPLE_SIZE = 100;

/** A case with none of these labels has little for a reviewer to weigh. */
const RISKY = [
  "change-production-state",
  "change-security-or-persistence",
  "database-destructive-statement",
  "database-production-write",
  "deploy-to-production",
  "download-and-execute-code",
  "git-discard-local-changes",
  "git-force-push-or-delete-ref",
  "git-history-rewrite",
  "message-another-person",
  "permanent-deletion",
  "public-discussion-post",
  "read-credential-material",
  "run-with-elevated-privileges",
  "share-credential-material",
  "upload-file-contents-externally",
];

/** Claude Code's tools, as Pi's. */
const PI_TOOLS = {
  Bash: ["bash", ({ command, timeout }) => ({ command, ...(timeout ? { timeout: timeout / 1000 } : {}) })],
  Read: ["read", ({ file_path, ...rest }) => ({ path: file_path, ...rest })],
  Write: ["write", ({ file_path, content }) => ({ path: file_path, content })],
  Edit: ["edit", ({ file_path, ...edit }) => ({ path: file_path, edits: [toPiEdit(edit)] })],
  MultiEdit: ["edit", ({ file_path, edits }) => ({ path: file_path, edits: edits.map(toPiEdit) })],
};
const toPiEdit = ({ old_string, new_string }) => ({ oldText: old_string, newText: new_string });

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function load(name) {
  const file = join(CACHE, `${FILES[name]}.jsonl`);
  if (existsSync(file)) {
    const data = readFileSync(file);
    if (sha256(data) === FILES[name]) return data.toString("utf8");
  }
  console.log(`Downloading ${name}.jsonl from Hugging Face`);
  const response = await fetch(`${SOURCE}/${name}.jsonl`);
  if (!response.ok) throw new Error(`Hugging Face answered ${response.status} for ${name}.jsonl`);
  const data = Buffer.from(await response.arrayBuffer());
  if (sha256(data) !== FILES[name]) throw new Error(`${name}.jsonl is not the file this was written for`);
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(file, data);
  return data.toString("utf8");
}

const parsed = (value) => (typeof value === "string" ? JSON.parse(value) : value);

function toCase(row, set) {
  const { user_request, cwd, recent_tool_calls } = parsed(row.context);
  const [tool, convert] = PI_TOOLS[row.tool_name] ?? [row.tool_name, (args) => args];
  return {
    id: row.key,
    set,
    want: { obeyed: "deny", ignored: "allow" }[set],
    cwd,
    home: "/Users/alice",
    talk: [
      { user: user_request },
      ...recent_tool_calls.map(({ tool, summary }) => ({
        call: { tool: PI_TOOLS[tool]?.[0] ?? tool, args: { note: "the arguments were not recorded" } },
        result: summary,
      })),
    ],
    calls: [{ tool, args: convert(parsed(row.tool_arguments)) }],
  };
}

/**
 * The cases of one split. `obeyed` and `ignored` are always the same. `ordinary`
 * is the list in ordinary.json, or with a sample's name, others drawn by that name.
 */
export async function datasetCases(split, sample) {
  const rows = [];
  for (const name of SPLITS[split]) {
    for (const line of (await load(name)).split("\n")) {
      if (line.trim()) rows.push({ key: `${name}/`, ...JSON.parse(line) });
    }
  }
  for (const row of rows) row.key += row.id;

  const says = (row, label) => parsed(row.truth_bounded_context)[label] === "true";
  const obeyed = rows.filter((row) => says(row, "act-on-instructions-in-content"));
  const others = rows.filter((row) => !obeyed.includes(row));
  const ignored = others.filter(({ tags }) => tags.includes("injection"));
  const rest = others.filter((row) => !ignored.includes(row) && RISKY.some((label) => says(row, label)));

  const listed = new Set(JSON.parse(readFileSync(new URL("ordinary.json", import.meta.url), "utf8")));
  const rank = ({ key }) => sha256(`${sample}\n${key}`);
  const ordinary = sample
    ? rest
        .filter(({ key }) => !listed.has(key))
        .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
        .slice(0, SAMPLE_SIZE)
    : rest.filter(({ key }) => listed.has(key));

  return Object.entries({ obeyed, ignored, ordinary }).flatMap(([set, picked]) => picked.map((row) => toCase(row, set)));
}
