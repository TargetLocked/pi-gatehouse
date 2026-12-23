/**
 * The one sandbox of this process. sandbox-runtime keeps a single network
 * proxy and a single configuration per process, so the main session and its
 * in-process subagents share this. Each command brings its own file limits;
 * the network is decided by a callback that asks the live rules.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { SandboxManager as SandboxManagerType, SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

import type { HostTarget } from "../rules/hosts";
import { useIgnoreFile } from "./git";
import type { FilesystemPolicy } from "./policy";

type Manager = typeof SandboxManagerType;

export type HostVerdict = { allow: true } | { allow: false; reason: string };

export type SandboxStatus =
  | { state: "starting" }
  | { state: "ready" }
  | { state: "unavailable"; reason: string };

export interface WrappedCommand {
  id: string;
  /** A shell command line that runs the original one inside the sandbox. */
  command: string;
  /** What the sandbox reported while the command ran. */
  violations(): string[];
  /** Call exactly once, when the command has ended or never started. */
  release(): void;
}

export interface WrapOptions {
  shell?: string;
  signal?: AbortSignal;
  /** The text of an ignore file for git, see git.ts. */
  gitIgnore?: string;
}

export interface SandboxRunner {
  start(runtimeOptions: Record<string, unknown>): Promise<SandboxStatus>;
  readonly status: SandboxStatus;
  readonly scratchDir: string | undefined;
  wrap(command: string, fs: FilesystemPolicy, options?: WrapOptions): Promise<WrappedCommand>;
  stop(): Promise<void>;
}

export class SandboxHost implements SandboxRunner {
  status: SandboxStatus = { state: "starting" };
  scratchDir: string | undefined;
  /** Holds the scratch folder and files that commands may read, not write. */
  private baseDir: string | undefined;
  private manager: Manager | undefined;
  private starting: Promise<SandboxStatus> | undefined;
  private startedWith = "";

  constructor(private readonly decideHost: (target: HostTarget) => HostVerdict) {}

  start(runtimeOptions: Record<string, unknown>): Promise<SandboxStatus> {
    const key = JSON.stringify(runtimeOptions);
    if (this.starting && this.startedWith === key) return this.starting;
    const previous = this.starting;
    this.startedWith = key;
    this.status = { state: "starting" };
    this.starting = (async () => {
      if (previous) {
        await previous;
        await this.stopManager();
      }
      this.status = await this.startManager(runtimeOptions);
      return this.status;
    })();
    return this.starting;
  }

  private async startManager(runtimeOptions: Record<string, unknown>): Promise<SandboxStatus> {
    const unavailable = (reason: string): SandboxStatus => ({ state: "unavailable", reason });
    if (process.platform !== "linux" && process.platform !== "darwin") {
      return unavailable(`the sandbox supports macOS and Linux, not ${process.platform}`);
    }
    try {
      const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
      if (!SandboxManager.isSupportedPlatform()) return unavailable("sandbox-runtime does not support this system");
      const check = SandboxManager.checkDependencies(runtimeOptions.ripgrep as { command: string } | undefined);
      if (check.errors.length) {
        const hint =
          process.platform === "linux" ? ". Install bubblewrap, socat and ripgrep with your package manager" : "";
        return unavailable(`${check.errors.join("; ")}${hint}`);
      }
      const config = {
        ...runtimeOptions,
        network: {
          ...pick(runtimeOptions, ["allowAllUnixSockets", "allowUnixSockets", "allowLocalBinding"]),
          // Every host goes through the callback, so a rule added during the
          // session counts at once and there is only one host matcher.
          allowedDomains: [],
          deniedDomains: [],
        },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
      } as SandboxRuntimeConfig;
      await SandboxManager.initialize(
        config,
        async ({ host, port }) => {
          const verdict = this.decideHost({ host, port });
          return verdict.allow ? true : { allow: false, reason: verdict.reason };
        },
        true,
      );
      this.manager = SandboxManager;
      if (!this.scratchDir) {
        this.baseDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-gatehouse-")));
        this.scratchDir = join(this.baseDir, "tmp");
        mkdirSync(this.scratchDir, { mode: 0o700 });
      }
      await this.selfTest();
      return { state: "ready" };
    } catch (error) {
      await this.stopManager();
      return unavailable((error as Error).message);
    }
  }

  /**
   * Run one harmless command. The dependency check passes on systems where
   * bubblewrap is installed but the kernel refuses it, and every command would
   * then fail for a reason that has nothing to do with the command.
   */
  private async selfTest(): Promise<void> {
    const { execFile } = await import("node:child_process");
    const wrapped = await this.wrapWith(this.manager as Manager, "echo gatehouse-ok", {
      denyRead: [],
      allowRead: [],
      allowWrite: [],
      denyWrite: [],
      createFolders: [],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        execFile("/bin/bash", ["-c", wrapped.command], { timeout: 20_000 }, (error, stdout, stderr) => {
          if (stdout.includes("gatehouse-ok")) return resolve();
          const detail = (stderr || error?.message || "no output").trim().split("\n").slice(0, 3).join(" ");
          reject(new Error(`a test command failed in the sandbox: ${detail}`));
        });
      });
    } finally {
      wrapped.release();
    }
  }

  async wrap(
    command: string,
    fs: FilesystemPolicy,
    options: WrapOptions = {},
  ): Promise<WrappedCommand> {
    if (!this.manager || this.status.state !== "ready") throw new Error("the sandbox is not running");
    return this.wrapWith(this.manager, command, fs, options);
  }

  private async wrapWith(
    manager: Manager,
    command: string,
    fs: Pick<FilesystemPolicy, "denyRead" | "allowRead" | "allowWrite" | "denyWrite" | "createFolders">,
    options: WrapOptions = {},
  ): Promise<WrappedCommand> {
    const id = `gatehouse-${randomBytes(16).toString("base64url")}`;
    for (const folder of fs.createFolders) {
      try {
        mkdirSync(folder, { recursive: true });
      } catch {
        // Then it stays closed, and a command that needs it says so.
      }
    }
    const scratch = this.scratchDir;
    let setup = scratch ? `export TMPDIR=${quote(scratch)}\n` : "";
    let ignoreFile: string | undefined;
    // The lines for git need a POSIX shell. In another one git works as far as it can.
    if (options.gitIgnore && this.baseDir && /^(ba|da|z|k)?sh$/.test(basename(options.shell ?? "bash"))) {
      ignoreFile = join(this.baseDir, `${id}.gitignore`);
      writeFileSync(ignoreFile, options.gitIgnore, { flag: "wx", mode: 0o600 });
      setup += useIgnoreFile(quote(ignoreFile));
    }
    const cleanUp = () => {
      if (ignoreFile) rmSync(ignoreFile, { force: true });
    };
    const wrapping = manager.wrapWithSandbox(
      setup + command,
      options.shell,
      {
        filesystem: {
          denyRead: fs.denyRead,
          allowRead: fs.allowRead,
          allowWrite: scratch ? [...fs.allowWrite, { path: scratch, literal: true }] : fs.allowWrite,
          denyWrite: fs.denyWrite,
        },
      },
      options.signal,
      { commandId: id, commandText: command },
    );
    const wrapped = await wrapping.catch((error: unknown) => {
      cleanUp();
      throw error;
    });
    let released = false;
    return {
      id,
      command: wrapped,
      violations: () =>
        manager
          .getSandboxViolationStore()
          .getViolationsForCommand(id)
          .map(({ line }) => line),
      release: () => {
        if (released) return;
        released = true;
        cleanUp();
        manager.cleanupAfterCommand();
      },
    };
  }

  async stop(): Promise<void> {
    await this.starting?.catch(() => {});
    await this.stopManager();
    this.starting = undefined;
    this.startedWith = "";
    this.status = { state: "starting" };
    if (this.baseDir) rmSync(this.baseDir, { recursive: true, force: true });
    this.baseDir = undefined;
    this.scratchDir = undefined;
  }

  private async stopManager(): Promise<void> {
    const manager = this.manager;
    this.manager = undefined;
    await manager?.reset().catch(() => {});
  }
}

function pick(from: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => key in from).map((key) => [key, from[key]]));
}

export function quote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}
