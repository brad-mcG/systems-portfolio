import { describe, it, expect } from 'vitest';
import { politeFetch, FetchError, type FetchLike } from '../src/fetch.js';
import { HostRateLimiter, type Clock } from '../src/rate-limit.js';

/** A clock that never really sleeps, but records how long it was asked to. */
function testClock(): Clock & { slept: number[]; t: number } {
  const c = {
    t: 0,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

function bodyOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function headers(map: Record<string, string>) {
  return { get: (n: string) => map[n.toLowerCase()] ?? null };
}

/** Scripted transport: one entry per request, in order. */
function scripted(
  steps: Array<{ status: number; headers?: Record<string, string>; body?: string }>,
): { impl: FetchLike; calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  const impl: FetchLike = async (url) => {
    calls.push(url);
    const step = steps[Math.min(i, steps.length - 1)]!;
    i++;
    return {
      status: step.status,
      headers: headers(step.headers ?? {}),
      body: step.body === undefined ? null : bodyOf(step.body),
    };
  };
  return { impl, calls };
}

const base = { userAgent: 'portfolio-crawler/1.0', minIntervalMs: 0 };

describe('politeFetch', () => {
  it('returns the body on a plain 200', async () => {
    const { impl } = scripted([{ status: 200, body: 'hello' }]);
    const res = await politeFetch('https://example.com/', { ...base, fetchImpl: impl });
    expect(res.status).toBe(200);
    expect(res.body).toBe('hello');
    expect(res.hops).toEqual(['https://example.com/']);
  });

  it('blocks a private address before any request is made', async () => {
    const { impl, calls } = scripted([{ status: 200, body: 'secrets' }]);
    await expect(
      politeFetch('http://169.254.169.254/latest/', { ...base, fetchImpl: impl }),
    ).rejects.toThrow(FetchError);
    expect(calls).toEqual([]);
  });

  it('REVALIDATES every redirect hop, so a public url cannot 302 into private space', async () => {
    // This is the bug the module exists to prevent: the first URL is entirely
    // legitimate, and the redirect target is the cloud metadata endpoint.
    const { impl, calls } = scripted([
      { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
      { status: 200, body: 'INSTANCE CREDENTIALS' },
    ]);
    const err = await politeFetch('https://totally-legit.example.com/', {
      ...base,
      fetchImpl: impl,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FetchError);
    expect((err as FetchError).failure).toMatchObject({
      kind: 'blocked',
      reason: 'private_or_reserved_address',
    });
    // The metadata endpoint was never contacted.
    expect(calls).toEqual(['https://totally-legit.example.com/']);
  });

  it('follows a safe redirect and records the hop chain', async () => {
    const { impl } = scripted([
      { status: 301, headers: { location: 'https://example.com/final' } },
      { status: 200, body: 'arrived' },
    ]);
    const res = await politeFetch('https://example.com/start', { ...base, fetchImpl: impl });
    expect(res.body).toBe('arrived');
    expect(res.hops).toEqual(['https://example.com/start', 'https://example.com/final']);
  });

  it('gives up after maxRedirects', async () => {
    let n = 0;
    const impl: FetchLike = async () => ({
      status: 302,
      headers: headers({ location: 'https://example.com/' + n++ }),
      body: null,
    });
    const err = await politeFetch('https://example.com/', {
      ...base,
      maxRedirects: 2,
      fetchImpl: impl,
    }).catch((e: unknown) => e);
    expect((err as FetchError).failure.kind).toBe('too_many_redirects');
  });

  it('enforces the size cap against bytes received, not Content-Length', async () => {
    // Content-Length claims 3 bytes; the stream delivers far more.
    const impl: FetchLike = async () => ({
      status: 200,
      headers: headers({ 'content-length': '3' }),
      body: bodyOf('x'.repeat(5000)),
    });
    const err = await politeFetch('https://example.com/', {
      ...base,
      maxBytes: 1000,
      fetchImpl: impl,
    }).catch((e: unknown) => e);
    expect((err as FetchError).failure.kind).toBe('too_large');
  });

  it('retries retryable statuses with growing, jittered backoff', async () => {
    const clock = testClock();
    const { impl, calls } = scripted([
      { status: 503 },
      { status: 503 },
      { status: 200, body: 'ok now' },
    ]);
    const res = await politeFetch('https://example.com/', {
      ...base,
      fetchImpl: impl,
      clock,
      baseBackoffMs: 100,
      random: () => 1, // pin jitter to its ceiling so the schedule is checkable
    });
    expect(res.body).toBe('ok now');
    expect(calls.length).toBe(3);
    expect(clock.slept).toEqual([100, 200]);
  });

  it('honors Retry-After in preference to computed backoff', async () => {
    const clock = testClock();
    const { impl } = scripted([
      { status: 429, headers: { 'retry-after': '7' } },
      { status: 200, body: 'ok' },
    ]);
    await politeFetch('https://example.com/', { ...base, fetchImpl: impl, clock, random: () => 1 });
    expect(clock.slept).toEqual([7000]);
  });

  it('does not retry a 404', async () => {
    const { impl, calls } = scripted([{ status: 404 }]);
    await expect(politeFetch('https://example.com/', { ...base, fetchImpl: impl })).rejects.toThrow(
      FetchError,
    );
    expect(calls.length).toBe(1);
  });

  it('surfaces a network failure after exhausting retries', async () => {
    const clock = testClock();
    const impl: FetchLike = async () => {
      throw new Error('ECONNRESET');
    };
    const err = await politeFetch('https://example.com/', {
      ...base,
      fetchImpl: impl,
      clock,
      maxRetries: 2,
    }).catch((e: unknown) => e);
    expect((err as FetchError).failure).toMatchObject({ kind: 'network', detail: 'ECONNRESET' });
  });

  it('paces separate calls to one host when they share a limiter', async () => {
    const clock = testClock();
    const limiter = new HostRateLimiter(1000, clock);
    const { impl, calls } = scripted([{ status: 200, body: 'a' }]);
    const opts = { userAgent: 'x', limiter, fetchImpl: impl, clock };

    await politeFetch('https://a.example.com/1', opts);
    expect(clock.slept).toEqual([]); // the first request to a host starts at once
    await politeFetch('https://a.example.com/2', opts);
    expect(clock.slept).toEqual([1000]); // the second waits out the interval
    await politeFetch('https://b.example.com/', opts);
    expect(clock.slept).toEqual([1000]); // another host is not held up by the first
    expect(calls).toHaveLength(3);
  });

  it('does not pace separate calls that do not share a limiter', async () => {
    // The documented default. A limiter made inside one call cannot see the next
    // call, so this pins the limit the README warns about.
    const clock = testClock();
    const { impl } = scripted([{ status: 200, body: 'a' }]);
    const opts = { userAgent: 'x', minIntervalMs: 1000, fetchImpl: impl, clock };

    await politeFetch('https://a.example.com/1', opts);
    await politeFetch('https://a.example.com/2', opts);
    expect(clock.slept).toEqual([]);
  });

  it('paces the redirect hops of a single call even without a shared limiter', async () => {
    const clock = testClock();
    const { impl } = scripted([
      { status: 302, headers: { location: 'https://a.example.com/final' } },
      { status: 200, body: 'arrived' },
    ]);
    await politeFetch('https://a.example.com/start', {
      userAgent: 'x',
      minIntervalMs: 1000,
      fetchImpl: impl,
      clock,
    });
    expect(clock.slept).toEqual([1000]); // the second hop to the same host waits
  });

  it('spaces a retry by its jittered backoff alone, without a limiter slot', async () => {
    // The documented exception to pacing. If a retry also had to wait for the
    // next 1000 ms slot, every worker that hit the same 503 would retry at the
    // same fixed offset and the jitter would do nothing.
    const retryDelayFor = async (jitter: number) => {
      const clock = testClock();
      const { impl, calls } = scripted([{ status: 503 }, { status: 200, body: 'ok now' }]);
      await politeFetch('https://a.example.com/', {
        userAgent: 'x',
        limiter: new HostRateLimiter(1000, clock),
        fetchImpl: impl,
        clock,
        baseBackoffMs: 500,
        random: () => jitter,
      });
      expect(calls).toHaveLength(2);
      return clock.slept;
    };
    expect(await retryDelayFor(0.2)).toEqual([100]); // 0.2 x 500 ms
    expect(await retryDelayFor(0.8)).toEqual([400]); // 0.8 x 500 ms: the jitter survives
  });
});

describe('HostRateLimiter', () => {
  it('queues concurrent callers for one host and lets other hosts through', async () => {
    // Time stands still in this clock, so the waits show the queue itself.
    const waits: number[] = [];
    const frozen: Clock = { now: () => 0, sleep: async (ms) => void waits.push(ms) };
    const limiter = new HostRateLimiter(1000, frozen);

    await Promise.all([
      limiter.acquire('a.example.com'),
      limiter.acquire('a.example.com'),
      limiter.acquire('a.example.com'),
      limiter.acquire('b.example.com'),
    ]);
    // The first caller for each host goes at once. The second and third callers
    // for the same host each get the next slot.
    expect(waits).toEqual([1000, 2000]);
  });
});
