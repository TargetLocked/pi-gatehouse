/**
 * Stops a deny loop: after 3 automatic denials in a row, or 10 in the last 50
 * reviews (Codex's limits), decisions move to you until you answer a prompt or
 * send a new message. In unattended mode a job goes on for longer, and stops
 * only when nothing got through many times in a row.
 */

const CONSECUTIVE_LIMIT = 3;
const WINDOW = 50;
const WINDOW_LIMIT = 10;
const UNATTENDED_LIMIT = 20;

export class CircuitBreaker {
  private recent: boolean[] = [];
  private consecutive = 0;

  record(denied: boolean): void {
    this.consecutive = denied ? this.consecutive + 1 : 0;
    this.recent.push(denied);
    if (this.recent.length > WINDOW) this.recent.shift();
  }

  get open(): boolean {
    return this.consecutive >= CONSECUTIVE_LIMIT || this.recent.filter(Boolean).length >= WINDOW_LIMIT;
  }

  /** Whether an unattended job is stuck. */
  get stuck(): boolean {
    return this.consecutive >= UNATTENDED_LIMIT;
  }

  reset(): void {
    this.recent = [];
    this.consecutive = 0;
  }
}
