/**
 * Files the agent may never write, whatever the rules say: gatehouse's own
 * config, log and code, and the places Pi loads code or settings from.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import { projectConfigFile } from "./config";
import { realPath } from "./rules/paths";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

const PI_FILES = ["extensions", "npm", "git", "settings.json", "mcp.json"];
const PI_GLOBAL_FILES = [...PI_FILES, "bin", "tools", "models.json", "auth.json", "trust.json"];

export function protectedPaths(agentDir: string, cwd: string, packageRoot = PACKAGE_ROOT): string[] {
  const project = join(cwd, CONFIG_DIR_NAME);
  const paths = [
    ...PI_GLOBAL_FILES.map((name) => join(agentDir, name)),
    ...PI_FILES.map((name) => join(project, name)),
    projectConfigFile(cwd),
  ];
  // Compiled extension code, which Pi loads again without looking at it.
  for (const temp of new Set([tmpdir(), "/tmp"])) {
    paths.push(join(temp, "jiti"), join(temp, "node-compile-cache"));
  }
  // Someone who works on gatehouse itself has it as the project.
  if (!`${realPath(packageRoot)}/`.startsWith(`${realPath(cwd)}/`)) paths.push(packageRoot);
  return paths;
}
