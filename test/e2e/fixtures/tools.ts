// Third-party tools as an extension author might write them, for the end-to-end tests.
import { spawn } from "node:child_process";

import { type AgentToolResult, createAgentSession, type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const text = (value: string): AgentToolResult<undefined> => ({ content: [{ type: "text" as const, text: value }], details: undefined });

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "run_it",
    label: "run_it",
    description: "Run a shell command",
    parameters: Type.Object({ command: Type.String() }),
    execute: (_id, { command }) =>
      new Promise<AgentToolResult<undefined>>((resolve) => {
        const child = spawn("bash", ["-c", command]);
        let output = "";
        child.stdout.on("data", (d) => (output += d));
        child.stderr.on("data", (d) => (output += d));
        child.on("close", () => resolve(text(output)));
      }),
  });

  pi.registerTool({
    name: "fetch_it",
    label: "fetch_it",
    description: "Fetch a page",
    parameters: Type.Object({ url: Type.String() }),
    execute: async (_id, { url }) => text(`fetched ${url}`),
  });

  // Runs the prompt in a session of its own, in this process.
  pi.registerTool({
    name: "delegate",
    label: "delegate",
    description: "Give a task to a subagent",
    parameters: Type.Object({ prompt: Type.String() }),
    async execute(_id, { prompt }, _signal, _onUpdate, ctx) {
      const { session } = await createAgentSession({
        cwd: ctx.cwd,
        model: ctx.model,
        sessionManager: SessionManager.inMemory(ctx.cwd),
      });
      try {
        await session.prompt(prompt);
        const results = session.messages.filter((m) => m.role === "toolResult");
        return text(results.map((m) => JSON.stringify(m.content)).join("\n"));
      } finally {
        session.dispose();
      }
    },
  });
}
