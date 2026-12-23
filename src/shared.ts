/**
 * What one Pi process shares between its sessions.
 *
 * Pi loads the extension anew for every session, in-process subagents
 * included, so anything they have in common hangs off `globalThis`: the prompt
 * queue, the sandbox, the rules you added for this session and the mode.
 */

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
  /** The conversation, for a subagent's reviews. */
  messages(): readonly unknown[];
  decideHost(target: HostTarget): HostVerdict;
}

export interface OneTimeApproval {
  key: string;
  /** What was approved, in words, for the reviewer. */
  summary: string;
  used: boolean;
}

export class SharedState {
  readonly sessions = new Map<string, LiveSession>();
  readonly sandbox: SandboxRunner;
  readonly queue: ApprovalQueue;
  sessionRules: Rule[] = [];
  approvals: OneTimeApproval[] = [];
  mode: Mode = "normal";

  constructor(sandbox?: SandboxRunner) {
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

  roleOf(hasUI: boolean, env: NodeJS.ProcessEnv = process.env): Role {
    // Someone at a screen is a person, whatever started the process.
    if (hasUI) return "main";
    if (this.sessions.size > 0) return "child";
    const parent = env[PARENT_ENV];
    return parent !== undefined && parent !== String(process.pid) ? "detached" : "main";
  }

  /** Forget what was meant for one conversation. */
  forgetSession(): void {
    this.sessionRules = [];
    this.approvals = [];
    this.mode = "normal";
  }
}

const KEY = Symbol.for("pi-gatehouse.shared.v1");

export function sharedState(): SharedState {
  const holder = globalThis as { [KEY]?: SharedState };
  holder[KEY] ??= new SharedState();
  return holder[KEY];
}
