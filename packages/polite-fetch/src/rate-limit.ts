/**
 * Per-host pacing. Politeness is per-origin: one slow site should not throttle
 * every other source in the crawl, and a global limiter would do exactly that.
 *
 * A limiter only knows about requests that went through that one instance. To
 * pace a whole crawl, make one and share it (see `PoliteFetchOptions.limiter`).
 *
 * Known limit: one map entry per host, never evicted. That is fine for a crawl
 * over a known list of sources. A crawl across millions of hosts would need to
 * sweep the entries whose slot is already in the past.
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export class HostRateLimiter {
  private readonly minIntervalMs: number;
  private readonly clock: Clock;
  /** host -> timestamp at which the next request for that host may start */
  private readonly nextFreeAt = new Map<string, number>();

  constructor(minIntervalMs: number, clock: Clock = systemClock) {
    this.minIntervalMs = minIntervalMs;
    this.clock = clock;
  }

  /** Resolves when it is this caller's turn for `host`. Reserves the slot first. */
  async acquire(host: string): Promise<void> {
    const now = this.clock.now();
    const earliest = this.nextFreeAt.get(host) ?? 0;
    const startAt = Math.max(now, earliest);
    // Reserve synchronously so concurrent callers queue instead of colliding.
    this.nextFreeAt.set(host, startAt + this.minIntervalMs);
    const wait = startAt - now;
    if (wait > 0) await this.clock.sleep(wait);
  }
}
