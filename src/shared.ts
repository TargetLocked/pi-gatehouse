/**
 * What one Pi process shares between its sessions.
 *
 * Pi loads the extension anew for every session, in-process subagents
 * included, so anything they have in common hangs off `globalThis`: the prompt
 * queue, the sandbox, the rules you added for this session and the mode.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { ApprovalQueue, type Presenter } from "./approval/queue";
import type { HostTarget } from "./rules/hosts";
import { HOST_REASON } from "./sandbox/blocks";
import { SandboxHost, type HostVerdict, type SandboxRunner } from "./sandbox/host";
import type { Mode, Rule } from "./types";

/** Set for child processes, so that a `pi` started by this one knows its place. */
export const PARENT_ENV = "PI_GATEHOUSE_PARENT";

export type Role =
  /** You talk to this session. */
  | "main"
  /** Started by another session in this process, which can forward prompts to you. */
  | "child"
  /** A separate Pi process started by an agent. Nobody can answer a prompt here. */
  | "detached";

export interface LiveSession {
  id: string;
  role: Role;
  presenter(): Presenter | undefined;
  /** The whole session path, for a subagent's reviews. */
  history(): readonly SessionEntry[];
  decideHost(target: HostTarget): HostVerdict;
}

export interface OneTimeApproval {
  key: string;
  used: boolean;
}

export class SharedState {
  readonly sessions = new Map<string, LiveSession>();
  readonly sandbox: SandboxRunner;
  readonly queue: ApprovalQueue;
  sessionRules: Rule[] = [];
  approvals: OneTimeApproval[] = [];
  mode: Mode = "normal";
  readonly startedByAgent: boolean;

  constructor(sandbox?: SandboxRunner, env: NodeJS.ProcessEnv = process.env) {
    this.startedByAgent = env[PARENT_ENV] !== undefined;
    this.queue = new ApprovalQueue(() => this.main?.presenter());
    this.sandbox = sandbox ?? new SandboxHost((target) => this.decideHost(target));
  }

  get main(): LiveSession | undefined {
    return [...this.sessions.values()].find((session) => session.role === "main");
  }

  /**
   * A host is open when every live session agrees. The proxy cannot tell which
   * session a connection belongs to, and sessions differ only when a subagent
   * works in a project with stricter rules.
   */
  decideHost(target: HostTarget): HostVerdict {
    if (this.sessions.size === 0) return { allow: false, reason: `${HOST_REASON} no session` };
    for (const session of this.sessions.values()) {
      const verdict = session.decideHost(target);
      if (!verdict.allow) return verdict;
    }
    return { allow: true };
  }

  /**
   * Subagents that share your screen are still subagents: what they are told
   * comes from an agent. So whoever starts while you have a session is a child.
   */
  roleOf(mode: string): Role {
    if (this.main) return "child";
    if (mode === "tui") return "main";
    return this.startedByAgent ? "detached" : "main";
  }

  /**
   * End your session. After a `/reload` the rules and approvals you gave still
   * count, but the code may be newer, so the next session starts with new objects.
   */
  async close(reason: string): Promise<void> {
    this.queue.cancelAll("the session ended");
    if (reason !== "reload") {
      this.sessionRules = [];
      this.approvals = [];
      this.mode = "normal";
    }
    if (reason !== "quit" && this.sessions.size > 0) return; // Subagents still use this one.
    const holder = globalThis as Holder;
    if (holder[KEY] === this) {
      const { sessionRules, approvals, mode, startedByAgent } = this;
      holder[KEY] = undefined;
      holder[KEPT] = { sessionRules, approvals, mode, startedByAgent };
    }
    await this.sandbox.stop();
  }
}

type Kept = Pick<SharedState, "sessionRules" | "approvals" | "mode"> & { startedByAgent: boolean };

const KEY = Symbol.for("pi-gatehouse.shared.v1");
const KEPT = Symbol.for("pi-gatehouse.kept.v1");
type Holder = { [KEY]?: SharedState; [KEPT]?: Kept };

export function sharedState(): SharedState {
  const holder = globalThis as Holder;
  if (!holder[KEY]) {
    const kept = holder[KEPT];
    const state = new SharedState(undefined, kept && !kept.startedByAgent ? {} : process.env);
    process.env[PARENT_ENV] = String(process.pid);
    if (kept) {
      state.sessionRules = kept.sessionRules;
      state.approvals = kept.approvals;
      state.mode = kept.mode;
    }
    holder[KEY] = state;
  }
  return holder[KEY] as SharedState;
}
