/**
 * Stops a deny loop: after 3 automatic denials in a row, or 10 in the last 50
 * reviews (Codex's limits), decisions move to you until you answer a prompt or
 * send a new message.
 */

const CONSECUTIVE_LIMIT = 3;
const WINDOW = 50;
const WINDOW_LIMIT = 10;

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

  reset(): void {
    this.recent = [];
    this.consecutive = 0;
  }
}
