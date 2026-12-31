import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { Background, MovedToBackground } from "../../src/background";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A command that prints and ends when told to. */
function command() {
  let runs = 0;
  let print: (text: string) => void = () => {};
  let exit: (code: number) => void = () => {};
  let stopped = false;
  const operations: BashOperations = {
    exec: (_command, _cwd, { onData, signal }) => {
      runs++;
      print = (text) => onData(Buffer.from(text));
      return new Promise((resolve, reject) => {
        exit = (exitCode) => resolve({ exitCode });
        signal?.addEventListener("abort", () => {
          stopped = true;
          reject(new Error("aborted"));
        });
      });
    },
  };
  return { operations, print: (t: string) => print(t), exit: (c: number) => exit(c), runs: () => runs, stopped: () => stopped };
}

/** `bg_run`, and the output and end of the job it starts. */
function jobs(background: Background<string>, { refuses = false } = {}) {
  const job = { command: "", output: "", end: undefined as unknown, claim: undefined as unknown, kill: new AbortController() };
  const executeTool = async (_name: string, args: unknown) => {
    job.command = (args as { command: string }).command;
    if (!refuses) {
      const id = "c1/1/1";
      job.claim = background.claim("bash", id);
      const onData = (data: Buffer) => void (job.output += data);
      void background
        .take(id)
        ?.operations.exec("", "/", { onData, signal: job.kill.signal })
        .then(
          (end) => (job.end = end),
          (error) => (job.end = error.message),
        );
    }
    return { result: { content: [{ type: "text", text: refuses ? "no" : "Started bg1." }] }, isError: refuses } as never;
  };
  return { job, ctx: { executeTool } };
}

function start(options: { refuses?: boolean; timeout?: number; after?: number; line?: string } = {}) {
  const background = new Background<string>();
  const slow = command();
  const { job, ctx } = jobs(background, options);
  const turn = new AbortController();
  let output = "";
  const line = options.line ?? "build";
  const movable = background.movable(slow.operations, { toolCallId: "c1", command: line, call: "the call", ctx, after: options.after ?? 0.02 });
  const result = movable
    .exec(line, "/", { onData: (d) => void (output += d), signal: turn.signal, timeout: options.timeout })
    .catch((error: Error) => error);
  return { background, slow, job, turn, result, output: () => output };
}

describe("slow commands", () => {
  it("leaves a quick one alone", async () => {
    const t = start();
    t.slow.print("hi");
    t.slow.exit(3);
    expect(await t.result).toEqual({ exitCode: 3 });
    expect(t.output()).toBe("hi");
    await tick(40);
    expect(t.job.command).toBe("");
  });

  it("hands the running process to a job, with all of its output", async () => {
    const t = start();
    t.slow.print("one\n");
    const moved = (await t.result) as Error;
    expect(moved).toBeInstanceOf(MovedToBackground);
    expect(moved.message).toMatch(/moved to the background\. Started bg1\.\nOutput so far:\none$/);
    t.turn.abort(); // The turn is over. The job isn't.
    t.slow.print("two\n");
    t.slow.exit(0);
    await tick();
    expect(t.job).toMatchObject({ claim: "taken", output: "one\ntwo\n", end: { exitCode: 0 } });
    expect(t.output()).toBe("one\n");
    expect(t.slow.runs()).toBe(1);
  });

  it("moves at the call's timeout when that comes first", async () => {
    expect(await start({ timeout: 0.02, after: 60 }).result).toBeInstanceOf(MovedToBackground);
  });

  it("stops the command with the job, or when the job's call never runs", async () => {
    const killed = start();
    await killed.result;
    killed.job.kill.abort();
    await tick();
    expect(killed.job.end).toBe("aborted");
    expect(killed.slow.stopped()).toBe(true);

    const background = new Background<string>();
    const slow = command();
    const executeTool = async () => {
      background.claim("bash", "c1/1/1");
      background.ended("c1/1/1");
      return { result: { content: [] }, isError: false } as never;
    };
    const movable = background.movable(slow.operations, { toolCallId: "c1", command: "x", call: "", ctx: { executeTool }, after: 0.01 });
    await movable.exec("x", "/", { onData: () => {} }).catch(() => {});
    expect(slow.stopped()).toBe(true);
  });

  it("keeps a refused one in the call, where its timeout and the turn still count", async () => {
    const ends = start({ refuses: true });
    await tick(40);
    ends.slow.exit(0);
    expect(await ends.result).toEqual({ exitCode: 0 });

    const late = start({ refuses: true, timeout: 0.06 });
    expect(await late.result).toEqual(new Error("timeout:0.06"));
    expect(late.slow.stopped()).toBe(true);

    const cancelled = start({ refuses: true });
    await tick(40);
    cancelled.turn.abort();
    expect(await cancelled.result).toEqual(new Error("aborted"));
  });

  it("blocks a job that comes too late, and knows its own jobs only", async () => {
    const t = start({ refuses: true });
    await tick(40);
    expect(t.background.claim("bash", "c1/1/1")).toBe("late");
    expect(t.background.claim("bg_run", "c1/1")).toBeUndefined();
    expect(t.background.claim("bash", "c2/1/1")).toBeUndefined();
    t.slow.exit(0);
  });

  it("knows the bash calls of bg_run jobs, which are in the background already", () => {
    const background = new Background<string>();
    background.claim("bg_run", "c1");
    background.claim("codemode", "c2");
    background.claim("bg_run", "c2/1");
    expect(["c1/1", "c2/1/1", "c1", "c2/2"].map((id) => background.isJob(id))).toEqual([true, true, false, false]);
  });

  it("gets a command that starts with sleep past bg_run", async () => {
    const t = start({ line: "sleep 5; make" });
    await t.result;
    expect(t.job.command).toBe("command sleep 5; make");
  });
});
