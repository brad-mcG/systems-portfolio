import { validateUrl, type RejectReason } from './ssrf.js';
import { HostRateLimiter, systemClock, type Clock } from './rate-limit.js';

export interface FetchResult {
  status: number;
  url: string;
  body: string;
  hops: string[];
}

export type FetchFailure =
  | { kind: 'blocked'; reason: RejectReason; detail: string }
  | { kind: 'too_many_redirects'; detail: string }
  | { kind: 'too_large'; detail: string }
  | { kind: 'http_error'; status: number; detail: string }
  | { kind: 'network'; detail: string };

export class FetchError extends Error {
  readonly failure: FetchFailure;
  constructor(failure: FetchFailure) {
    super(failure.kind + ': ' + failure.detail);
    this.name = 'FetchError';
    this.failure = failure;
  }
}

/** Minimal structural type so this package never depends on one fetch implementation. */
export type FetchLike = (
  url: string,
  init: { redirect: 'manual'; headers: Record<string, string> },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

export interface PoliteFetchOptions {
  userAgent: string;
  /** Gap between requests to one host. Not used when `limiter` is passed. */
  minIntervalMs?: number;
  /**
   * Pacing needs memory that outlives one call. Create ONE `HostRateLimiter` and
   * pass it to every call that should be paced together. Without it each call
   * makes a private limiter, which can only space out its own redirect hops:
   * two separate calls to the same host are then not paced against each other.
   * Retries never take a slot. They are spaced by backoff.
   */
  limiter?: HostRateLimiter;
  maxRedirects?: number;
  maxBytes?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  fetchImpl?: FetchLike;
  clock?: Clock;
  /** Injectable so backoff is deterministic under test. Returns [0, 1). */
  random?: () => number;
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Read a body with a hard ceiling, enforced WHILE streaming.
 *
 * Trusting Content-Length is not enough: it is advisory, a server may omit it,
 * and a broken or hostile one can understate it. The cap has to be measured
 * against bytes actually received, and the read abandoned the moment it trips.
 */
async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new FetchError({ kind: 'too_large', detail: 'exceeded ' + maxBytes + ' bytes' });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    joined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(joined);
}

function retryDelayMs(
  attempt: number,
  base: number,
  rand: () => number,
  retryAfter: string | null,
): number {
  if (retryAfter !== null) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  }
  // Exponential backoff with FULL jitter. Undithered, every worker that tripped
  // the same 429 retries in lockstep and rebuilds the burst that caused it.
  const ceiling = base * 2 ** attempt;
  return Math.floor(rand() * ceiling);
}

/**
 * Fetch a URL politely and safely.
 *
 * The load-bearing detail is redirect handling: redirects are followed MANUALLY
 * so that every hop is revalidated. Validating the URL you were handed and then
 * letting the HTTP client follow redirects itself is the usual shape of this
 * bug, because a perfectly public URL is free to 302 you to 169.254.169.254 and
 * the allowlist never sees the address that actually gets requested.
 */
export async function politeFetch(
  target: string,
  opts: PoliteFetchOptions,
): Promise<FetchResult> {
  const {
    userAgent,
    minIntervalMs = 1000,
    maxRedirects = 5,
    maxBytes = 5 * 1024 * 1024,
    maxRetries = 3,
    baseBackoffMs = 500,
    fetchImpl = globalThis.fetch as unknown as FetchLike,
    clock = systemClock,
    random = Math.random,
  } = opts;

  // A limiter made here dies with this call, so it only paces this call's own
  // redirect hops. Pacing across calls needs the caller's shared `opts.limiter`.
  const limiter =
    opts.limiter ?? (minIntervalMs > 0 ? new HostRateLimiter(minIntervalMs, clock) : null);
  const hops: string[] = [];
  let current = target;

  for (let redirect = 0; redirect <= maxRedirects; redirect++) {
    const verdict = validateUrl(current);
    if (!verdict.ok) {
      throw new FetchError({ kind: 'blocked', reason: verdict.reason, detail: verdict.detail });
    }
    hops.push(verdict.url);
    // One slot per hop. Retries below are spaced by their jittered backoff alone:
    // making them wait for the next slot as well would pin every retry to the
    // same fixed offset and cancel the jitter.
    if (limiter) await limiter.acquire(verdict.host);

    let res: Awaited<ReturnType<FetchLike>> | null = null;
    let lastNetworkError = 'request failed';

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        res = await fetchImpl(verdict.url, {
          redirect: 'manual',
          headers: { 'user-agent': userAgent, accept: '*/*' },
        });
      } catch (e) {
        lastNetworkError = e instanceof Error ? e.message : String(e);
        res = null;
      }
      const shouldRetry = res === null || RETRYABLE.has(res.status);
      if (!shouldRetry || attempt === maxRetries) break;
      const after = res !== null ? res.headers.get('retry-after') : null;
      await clock.sleep(retryDelayMs(attempt, baseBackoffMs, random, after));
    }

    if (res === null) throw new FetchError({ kind: 'network', detail: lastNetworkError });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (location === null) {
        throw new FetchError({
          kind: 'http_error',
          status: res.status,
          detail: 'redirect without a location header',
        });
      }
      current = new URL(location, verdict.url).toString();
      continue;
    }

    if (res.status >= 400) {
      throw new FetchError({ kind: 'http_error', status: res.status, detail: verdict.url });
    }

    return {
      status: res.status,
      url: verdict.url,
      body: await readCapped(res.body, maxBytes),
      hops,
    };
  }

  throw new FetchError({ kind: 'too_many_redirects', detail: hops.join(' -> ') });
}
