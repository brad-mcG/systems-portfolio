/**
 * Freshness canaries.
 *
 * Every other guard in this package handles a failure that throws. This one
 * handles the failure that does not. A scraper whose selectors stopped matching
 * returns zero rows, exits cleanly, and looks healthy on every dashboard. The
 * data quietly stops arriving and nobody notices until someone asks why the
 * numbers look thin. Yield has to be monitored as a first-class signal, because
 * from the outside "succeeded, found nothing" and "is broken" look identical.
 */

export interface Observation {
  source: string;
  itemCount: number;
  at: number;
}

export type CanaryStatus = 'ok' | 'zero_yield' | 'stale' | 'never_seen';

export interface CanaryVerdict {
  source: string;
  status: CanaryStatus;
  detail: string;
}

export interface CanaryPolicy {
  /** Consecutive zero-item runs tolerated before a source is flagged. */
  zeroYieldRuns: number;
  /** How long a source may go without producing any item before it is stale. */
  maxSilenceMs: number;
}

export class FreshnessCanary {
  private readonly policy: CanaryPolicy;
  private readonly lastNonEmptyAt = new Map<string, number>();
  private readonly lastSeenAt = new Map<string, number>();
  private readonly consecutiveZero = new Map<string, number>();

  constructor(policy: CanaryPolicy) {
    this.policy = policy;
  }

  record(o: Observation): void {
    this.lastSeenAt.set(o.source, o.at);
    if (o.itemCount > 0) {
      this.lastNonEmptyAt.set(o.source, o.at);
      this.consecutiveZero.set(o.source, 0);
    } else {
      this.consecutiveZero.set(o.source, (this.consecutiveZero.get(o.source) ?? 0) + 1);
    }
  }

  evaluate(source: string, now: number): CanaryVerdict {
    if (!this.lastSeenAt.has(source)) {
      return { source, status: 'never_seen', detail: 'no run has ever been recorded' };
    }
    const zeros = this.consecutiveZero.get(source) ?? 0;
    if (zeros >= this.policy.zeroYieldRuns) {
      return { source, status: 'zero_yield', detail: zeros + ' consecutive runs returned 0 items' };
    }
    const lastGood = this.lastNonEmptyAt.get(source);
    if (lastGood === undefined) {
      return { source, status: 'stale', detail: 'has never produced an item' };
    }
    const silence = now - lastGood;
    if (silence > this.policy.maxSilenceMs) {
      return { source, status: 'stale', detail: 'no items for ' + silence + 'ms' };
    }
    return { source, status: 'ok', detail: 'last non-empty ' + silence + 'ms ago' };
  }

  /** Everything currently worth waking a human for. */
  alerts(now: number): CanaryVerdict[] {
    const out: CanaryVerdict[] = [];
    for (const source of this.lastSeenAt.keys()) {
      const v = this.evaluate(source, now);
      if (v.status !== 'ok') out.push(v);
    }
    return out;
  }
}
