/**
 * Pi's bash tool, with every command in the sandbox unless the gate cleared it
 * to run without. Pi's own implementation does the work: only the command line
 * it executes is replaced.
 */

import {
  type BashOperations,
  createBashToolDefinition,
  createLocalBashOperations,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { type Background, MovedToBackground } from "./background";
import type { Gate } from "./gate";
import type { FilesystemPolicy } from "./sandbox/policy";

/** What is left to do for a command once it ends. */
export interface BashCall {
  id: string;
  command: string;
  /** Unset for a command that runs without the sandbox. */
  fs?: FilesystemPolicy;
  violations: string[];
}

export interface BashOptions {
  gate(ctx: ExtensionContext): Gate;
  background: Background<BashCall>;
  /** Pi's `shellPath` and `shellCommandPrefix` settings. */
  shell(): { shellPath?: string; commandPrefix?: string };
}

/** The macOS log stream delivers what the sandbox stopped a moment after the command ends. */
const REPORT_DELAY_MS = process.platform === "darwin" ? 200 : 0;

const parameters = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
  unsandboxed: Type.Optional(
    Type.Boolean({
      description:
        "Ask to run this one command without the sandbox. Only for commands that cannot work inside it. Usually the user has to approve it.",
    }),
  ),
  justification: Type.Optional(
    Type.String({ description: "With unsandboxed: why the command cannot work in the sandbox, in one sentence for the user" }),
  ),
});

type BashDefinition = ReturnType<typeof createBashToolDefinition>;
type BashResult = Awaited<ReturnType<BashDefinition["execute"]>>;

export function createGatedBash(options: BashOptions): ToolDefinition<typeof parameters, any, any> {
  const base = createBashToolDefinition(process.cwd());
  return {
    ...(base as unknown as ToolDefinition<typeof parameters, any, any>),
    description: `${base.description} Commands run in a sandbox that limits which files they write and which hosts they reach. Processes left in the background end with the command.`,
    parameters,
    async execute(toolCallId, params, signal, onUpdate, ctx): Promise<BashResult> {
      const { command, timeout } = params;
      const gate = options.gate(ctx);
      const { shellPath, commandPrefix } = options.shell();

      /** Run a call to its end. For a job that took over a slow command, that is another call than the one it began in. */
      const run = async (call: BashCall, operations: BashOperations | undefined): Promise<BashResult> => {
        const report = (output: string, failed: boolean) =>
          call.fs && gate.reportBlocks(call.id, call.command, { output, failed, violations: call.violations, fs: call.fs });
        let result: BashResult;
        try {
          result = await createBashToolDefinition(ctx.cwd, { shellPath, commandPrefix, operations }).execute(
            toolCallId,
            { command, timeout },
            signal,
            onUpdate,
            ctx,
          );
        } catch (error) {
          if (error instanceof MovedToBackground) return { content: [{ type: "text", text: error.message }], details: undefined };
          const message = error instanceof Error ? error.message : String(error);
          const note = report(message, true);
          throw note ? new Error(`${message}\n\n${note}`) : error;
        }
        const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        const note = report(text, (result as { isError?: boolean }).isError === true);
        return note ? withNote(result, note) : result;
      };

      const slow = options.background.take(toolCallId);
      if (slow) return run(slow.call, slow.operations);

      const call: BashCall = { id: toolCallId, command, violations: [] };
      let operations: BashOperations | undefined;
      if (gate.runMode(toolCallId, command) === "sandboxed") {
        call.fs = gate.filesystem();
        operations = sandboxed(gate, call.fs, shellPath, (lines) => {
          call.violations = lines;
        });
      }
      // A call from another tool stays: a script wants its output, and a job is in the background already.
      if (!toolCallId.includes("/") && gate.movesSlowCommands(ctx.tools)) {
        operations = options.background.movable(operations ?? createLocalBashOperations({ shellPath }), { toolCallId, command, call, ctx });
      }
      return run(call, operations);
    },
  };
}

/** Whether the bash tool Pi ended up with is this one: the first extension to register a name keeps it. */
export function isGatedBash(tool: { parameters?: unknown } | undefined): boolean {
  const properties = (tool?.parameters as { properties?: object } | undefined)?.properties;
  return properties !== undefined && "unsandboxed" in properties;
}

function sandboxed(
  gate: Gate,
  fs: FilesystemPolicy,
  shellPath: string | undefined,
  onViolations: (lines: string[]) => void,
): BashOperations {
  const local = createLocalBashOperations({ shellPath });
  return {
    async exec(command, cwd, options) {
      const wrapped = await gate.wrap(command, fs, options.signal, shellPath);
      try {
        return await local.exec(wrapped.command, cwd, options);
      } finally {
        if (REPORT_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS));
        onViolations(wrapped.violations());
        wrapped.release();
      }
    },
  };
}

/** Add the note for the model and for scripts, which only see the structured output. */
function withNote(result: BashResult, note: string): BashResult {
  const structured = (result as { structuredContent?: { output?: unknown } }).structuredContent;
  return {
    ...result,
    content: [...result.content, { type: "text", text: note }],
    ...(structured && typeof structured.output === "string"
      ? { structuredContent: { ...structured, output: `${structured.output}\n\n${note}` } }
      : {}),
  } as BashResult;
}
