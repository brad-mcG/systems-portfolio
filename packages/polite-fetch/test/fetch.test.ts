import { describe, it, expect } from 'vitest';
import { politeFetch, FetchError, type FetchLike } from '../src/fetch.js';
import type { Clock } from '../src/rate-limit.js';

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

  it('paces requests per host rather than globally', async () => {
    const clock = testClock();
    const { impl } = scripted([{ status: 200, body: 'a' }]);
    await politeFetch('https://a.example.com/', {
      userAgent: 'x',
      minIntervalMs: 1000,
      fetchImpl: impl,
      clock,
    });
    // A fresh host starts immediately; nothing was waited on.
    expect(clock.slept).toEqual([]);
  });
});
