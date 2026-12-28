/**
 * The audit log: one JSON line per decided call, and one more for every
 * sandboxed command that hit a limit, tied to the call by `callId`.
 *
 * It names files and commands but never file contents, and it masks values that
 * look like secrets. Only your user account can read it.
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

import type { RiskLevel, UserAuthorization } from "../reviewer/assessment";
import type { DecisionSource, RuleOrigin } from "../types";

const MAX_BYTES = 10 * 1024 * 1024;

export interface RuleRecord {
  surface: string;
  pattern: string;
  action: string;
  origin: RuleOrigin;
  file?: string;
}

export interface ReviewRecord {
  outcome?: "allow" | "deny";
  risk?: RiskLevel;
  /** How clearly you asked for it, as the reviewer scored it. */
  authorization?: UserAuthorization;
  reason?: string;
  model?: string;
  /** What the reviewer looked up first. */
  checks?: string[];
  ms?: number;
  failure?: string;
}

export interface CallRecord {
  type: "call";
  time: string;
  session: string;
  cwd: string;
  callId: string;
  parentCallId?: string;
  subagent?: boolean;
  tool: string;
  /** What the call acts on: the command, the paths, the hosts. */
  target: string;
  decision: "allow" | "deny";
  source: DecisionSource;
  /** Why, in words. Always set for a denial. */
  reason?: string;
  rules?: RuleRecord[];
  review?: ReviewRecord;
  manual?: { choice: string; note?: string; followedAdvice?: boolean };
  sandbox?: "on" | "off" | "bypassed" | "unavailable";
  /** A verdict or approval given earlier was used again. */
  reused?: boolean;
  /** From the call until the decision. */
  ms: number;
}

export interface SandboxRecord {
  type: "sandbox";
  time: string;
  session: string;
  cwd: string;
  callId: string;
  tool: string;
  target: string;
  decision: "deny";
  source: "sandbox";
  blocks: SandboxBlock[];
}

export interface SandboxBlock {
  kind: "host" | "write" | "read";
  /** `example.com:443` or an absolute path. */
  value: string;
  /** Whether the sandbox reported it, or it was inferred from the output. */
  certain: boolean;
  /** A deny or ask rule names it, as opposed to no allow rule. */
  byRule?: boolean;
  /** Why it is blocked, when a rule would not change it. */
  fixed?: string;
}

export type AuditRecord = CallRecord | SandboxRecord;

export class AuditLog {
  private failed = false;

  constructor(
    readonly file: string,
    private readonly enabled: () => boolean,
    private readonly onFailure: (message: string) => void = () => {},
  ) {}

  write(record: AuditRecord): void {
    if (!this.enabled()) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES) renameSync(this.file, `${this.file}.1`);
      const isNew = !existsSync(this.file);
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      if (isNew) chmodSync(this.file, 0o600);
      this.failed = false;
    } catch (error) {
      if (!this.failed) this.onFailure(`could not write the audit log: ${(error as Error).message}`);
      this.failed = true;
    }
  }

  /** Every record, oldest first, the rotated file included. */
  read(): AuditRecord[] {
    return [`${this.file}.1`, this.file].flatMap((file) => {
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line) => {
          try {
            return line ? [JSON.parse(line) as AuditRecord] : [];
          } catch {
            return [];
          }
        });
    });
  }
}
