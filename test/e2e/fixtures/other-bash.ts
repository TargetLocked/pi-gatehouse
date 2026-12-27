// An extension that replaces the bash tool before gatehouse can.
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.registerTool(createBashToolDefinition(process.cwd()));
}
