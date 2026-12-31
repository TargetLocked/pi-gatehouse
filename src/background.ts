/**
 * Moves a slow bash command to the background, with pi-background's `bg_run`.
 *
 * pi-background does this for Pi's own bash and leaves a replaced one alone.
 * But `bg_run` runs its command through whichever bash there is. So when a
 * command is slow, gatehouse starts a `bg_run` job for it, and the bash call
 * that the job makes takes over the running process instead of starting one.
 */

import type { BashOperations, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

export const BACKGROUND_TOOL = "bg_run";
/** As in pi-background. A shorter timeout of the call's own comes first. */
const MOVE_AFTER_SECONDS = 120;
/** What pi-background tells the agent about Pi's own bash, word for word. */
export const MOVE_GUIDELINE = `A bash command still running after ${MOVE_AFTER_SECONDS} seconds, or after its timeout if that is shorter, moves to the background on its own, as if started with ${BACKGROUND_TOOL}, and you get its job id instead of its output; it is not stopped. Still start a command you expect to take that long with ${BACKGROUND_TOOL}, so you choose wake_on and the turn isn't held up first.`;
/** How long the job may take to make its bash call. The command keeps running meanwhile. */
const PICKUP_MS = 10_000;
/** Output from before the move that the job's log gets. */
const KEPT_BYTES = 1024 * 1024;
const SHOWN_LINES = 20;

/** Thrown out of the bash call whose command moved. The message is for the agent. */
export class MovedToBackground extends Error {}

/** A running command that a job can take over. `T` is what the caller needs to finish the call. */
interface Handover<T> {
  call: T;
  operations: BashOperations;
  stop(): void;
}

type Exit = Awaited<ReturnType<BashOperations["exec"]>>;

export class Background<T> {
  /** By the id of the call that started the command, while its job may take over. */
  private readonly offers = new Map<string, Handover<T> & { pickedUp(): void }>();
  /** Calls whose offer is over, whether a job took it or not. */
  private readonly closed = new Set<string>();
  /** The ids of all `bg_run` calls. */
  private readonly jobs = new Set<string>();
  /** By the id of the job's bash call. */
  private readonly taken = new Map<string, Handover<T>>();

  /**
   * Whether a call comes from a job that takes over a running command. That
   * command was cleared when it started, and nothing new will run. A call that
   * comes too late has to be blocked, because it would run the command again.
   */
  claim(toolName: string, toolCallId: string): "taken" | "late" | undefined {
    if (toolName === BACKGROUND_TOOL) this.jobs.add(toolCallId);
    if (toolName !== "bash") return undefined;
    // The job's bash call is two levels down.
    const from = parentOf(parentOf(toolCallId));
    if (this.closed.has(from)) return "late";
    const offer = this.offers.get(from);
    if (!offer) return undefined;
    this.close(from);
    this.taken.set(toolCallId, offer);
    offer.pickedUp();
    return "taken";
  }

  /** Whether a job made this bash call, so that it is in the background already. */
  isJob(toolCallId: string): boolean {
    return this.jobs.has(parentOf(toolCallId));
  }

  /** What a claimed call goes on with. */
  take(toolCallId: string): Handover<T> | undefined {
    const handover = this.taken.get(toolCallId);
    this.taken.delete(toolCallId);
    return handover;
  }

  /** A claimed call ended. If it never got to run, such as when another extension blocked it, nothing else stops the command. */
  ended(toolCallId: string): void {
    this.take(toolCallId)?.stop();
  }

  /** `operations`, except that a slow command moves to a job. If that fails, it stays and its timeout counts. */
  movable(
    operations: BashOperations,
    { toolCallId, command, call, ctx, after = MOVE_AFTER_SECONDS }: {
      toolCallId: string;
      command: string;
      call: T;
      ctx: Pick<ExtensionToolContext, "executeTool">;
      after?: number;
    },
  ): BashOperations {
    return {
      exec: (line, cwd, options) => {
        const { timeout, signal, onData, ...rest } = options;
        // Pi has its own words for a timeout that makes no sense.
        if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) return operations.exec(line, cwd, options);

        // The job outlives the turn, so the turn's signal only counts until the move.
        const stop = new AbortController();
        const forward = () => stop.abort();
        if (signal?.aborted) forward();
        signal?.addEventListener("abort", forward, { once: true });

        const output = new Tail(KEPT_BYTES);
        let sink = (data: Buffer) => {
          output.add(data);
          onData(data);
        };
        const running = operations.exec(line, cwd, { ...rest, signal: stop.signal, onData: (data) => sink(data) });

        return new Promise<Exit>((resolve, reject) => {
          let timer: NodeJS.Timeout | undefined;
          let timedOut = false;
          const settle = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", forward);
          };
          /** The command ends in this call. */
          const stay = () =>
            running
              .then(resolve, (error) => reject(timedOut ? new Error(`timeout:${timeout}`) : error))
              .finally(settle);

          const wait = Math.min(timeout ?? after, after);
          const move = async () => {
            moving = true;
            const started = await this.startJob(toolCallId, command, ctx, {
              call,
              stop: forward,
              operations: {
                exec: (_line, _cwd, job) => {
                  if (job.signal?.aborted) forward();
                  job.signal?.addEventListener("abort", forward, { once: true });
                  for (const data of output.chunks) job.onData(data);
                  sink = job.onData;
                  return running;
                },
              },
            });
            if (started !== undefined) {
              settle();
              reject(
                new MovedToBackground(
                  `Still running after ${wait} seconds, so it moved to the background. ${started}\nOutput so far:\n${output.lastLines(SHOWN_LINES) || "(no output)"}`,
                ),
              );
              return;
            }
            if (timeout !== undefined) {
              timer = setTimeout(() => {
                timedOut = true;
                stop.abort();
              }, (timeout - wait) * 1000);
            }
            void stay();
          };

          let moving = false;
          timer = setTimeout(() => void move(), wait * 1000);
          // Once the job has been asked for, it gets the command, even one that ends right then.
          const ended = () => {
            if (!moving) void stay();
          };
          running.then(ended, ended);
        });
      },
    };
  }

  private close(toolCallId: string): void {
    this.offers.delete(toolCallId);
    this.closed.add(toolCallId);
  }

  /** Resolves with what `bg_run` said once the job has the command, or with nothing if it won't take it. */
  private async startJob(
    toolCallId: string,
    command: string,
    ctx: Pick<ExtensionToolContext, "executeTool">,
    handover: Handover<T>,
  ): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const pickup = new Promise<void>((resolve) => {
      this.offers.set(toolCallId, { ...handover, pickedUp: resolve });
      timer = setTimeout(resolve, PICKUP_MS);
    });
    const job = ctx.executeTool(BACKGROUND_TOOL, { command: jobCommand(command) }).then(
      ({ result, isError }) => ({
        ok: !isError,
        text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
      }),
      () => ({ ok: false, text: "" }),
    );
    // A refused job never makes its call.
    await Promise.race([pickup, job.then(({ ok }) => (ok ? pickup : undefined))]);
    clearTimeout(timer);
    if (this.offers.has(toolCallId)) {
      this.close(toolCallId);
      return undefined;
    }
    return (await job).text;
  }
}

/** Pi names a nested call `<parent id>/<n>`. */
function parentOf(toolCallId: string): string {
  return toolCallId.slice(0, Math.max(0, toolCallId.lastIndexOf("/")));
}

/**
 * `bg_run` refuses commands that start with `sleep`, because agents use them
 * as timers. This one is running already, and pi-background moves it as well
 * when it runs in Pi's own bash.
 */
function jobCommand(command: string): string {
  return command.replace(/^\s*(?=sleep\s)/, "command ");
}

/** The last output of a command, in the pieces it came in. */
class Tail {
  chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly limit: number) {}

  add(data: Buffer): void {
    this.chunks.push(data);
    this.size += data.length;
    while (this.size - (this.chunks[0]?.length ?? 0) >= this.limit) this.size -= this.chunks.shift()?.length ?? 0;
  }

  lastLines(count: number): string {
    return Buffer.concat(this.chunks).toString("utf8").trimEnd().split("\n").slice(-count).join("\n");
  }
}
