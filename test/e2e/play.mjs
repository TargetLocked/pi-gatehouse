// Try the extension by hand: the real Pi in this terminal, with the scripted
// model of harness.mjs. Type calls as JSON, for example:
//   [{"tool":"bash","args":{"command":"ls"}}]
// Usage: node test/e2e/play.mjs ['<gatehouse config as JSON>'] [extension.ts ...]
import { spawnSync, spawn } from "node:child_process";
import { createWorkspace, PI, piArguments, startModel } from "./harness.mjs";

const [config = "{}", ...extensions] = process.argv.slice(2);
const model = await startModel();
const workspace = createWorkspace(model, {
  config: JSON.parse(config),
  settings: { defaultTools: ["+codemode", "+grep"] },
  files: { "notes.txt": "hello\n", ".env": "API_TOKEN=not-a-real-one\n" },
});
spawnSync("git", ["init", "-q"], { cwd: workspace.project });
console.log(`Workspace: ${workspace.work}`);
const child = spawn(PI, piArguments(extensions), { cwd: workspace.project, env: workspace.env, stdio: "inherit" });
child.on("close", (code) => {
  model.close();
  process.exit(code ?? 1);
});
