import { describe, it, expect } from 'vitest';
import { FreshnessCanary } from '../src/canary.js';

const policy = { zeroYieldRuns: 3, maxSilenceMs: 24 * 60 * 60 * 1000 };

describe('FreshnessCanary', () => {
  it('reports ok while a source keeps producing', () => {
    const c = new FreshnessCanary(policy);
    c.record({ source: 'letting-tabs', itemCount: 12, at: 1000 });
    expect(c.evaluate('letting-tabs', 2000).status).toBe('ok');
  });

  it('tolerates an occasional empty run', () => {
    // A quiet day is normal. One empty run is not a defect.
    const c = new FreshnessCanary(policy);
    c.record({ source: 'council-minutes', itemCount: 4, at: 0 });
    c.record({ source: 'council-minutes', itemCount: 0, at: 100 });
    expect(c.evaluate('council-minutes', 200).status).toBe('ok');
  });

  it('flags zero_yield once empty runs become a streak', () => {
    // This is the case that never throws: the scraper "succeeds" every time.
    const c = new FreshnessCanary(policy);
    c.record({ source: 'ebid-awards', itemCount: 9, at: 0 });
    for (const at of [100, 200, 300]) c.record({ source: 'ebid-awards', itemCount: 0, at });
    const v = c.evaluate('ebid-awards', 400);
    expect(v.status).toBe('zero_yield');
    expect(v.detail).toContain('3 consecutive');
  });

  it('resets the streak as soon as items come back', () => {
    const c = new FreshnessCanary(policy);
    for (const at of [0, 100]) c.record({ source: 's', itemCount: 0, at });
    c.record({ source: 's', itemCount: 5, at: 200 });
    c.record({ source: 's', itemCount: 0, at: 300 });
    expect(c.evaluate('s', 400).status).toBe('ok');
  });

  it('flags stale when a source has produced nothing for too long', () => {
    const c = new FreshnessCanary(policy);
    c.record({ source: 'advert-board', itemCount: 3, at: 0 });
    const twoDays = 48 * 60 * 60 * 1000;
    const v = c.evaluate('advert-board', twoDays);
    expect(v.status).toBe('stale');
  });

  it('distinguishes a source that never ran from one that ran and found nothing', () => {
    const c = new FreshnessCanary(policy);
    expect(c.evaluate('never-configured', 0).status).toBe('never_seen');
    c.record({ source: 'ran-empty', itemCount: 0, at: 0 });
    expect(c.evaluate('ran-empty', 0).status).toBe('stale');
  });

  it('alerts() returns only the sources needing attention', () => {
    const c = new FreshnessCanary(policy);
    c.record({ source: 'healthy', itemCount: 7, at: 1000 });
    for (const at of [0, 100, 200]) c.record({ source: 'broken', itemCount: 0, at });
    const alerts = c.alerts(2000);
    expect(alerts.map((a) => a.source)).toEqual(['broken']);
  });
});
