# polite-fetch

The HTTP layer a crawler actually needs. Four guards that each exist because of a specific way scrapers fail in production, and one that exists because of the way they fail *without telling you*.

Framework-agnostic and network-free under test: the transport, the clock, and the jitter source are all injected, so every behavior below is verified deterministically without a single real request.

## The four things it does

### 1. SSRF validation on every redirect hop

This is the load-bearing one, and it is the part that is easy to get subtly wrong.

The usual implementation validates the URL it was handed against a blocklist of private ranges, then hands the request to an HTTP client with default redirect following. That code is still vulnerable, because **the address you validated is not necessarily the address that gets requested.** A perfectly legitimate public URL is free to answer `302 Location: http://169.254.169.254/latest/meta-data/`, and the client follows it obediently. Your allowlist never sees the hop that mattered.

So redirects are followed **manually**, and `validateUrl` runs again on every hop:

```ts
// blocked before the metadata endpoint is ever contacted
await politeFetch('https://totally-legit.example.com/', { userAgent });
// -> FetchError { kind: 'blocked', reason: 'private_or_reserved_address' }
```

The address checks cover loopback, RFC1918, link-local (`169.254/16`, where cloud instance metadata lives), CGNAT, benchmarking and multicast space, IPv6 loopback and unique-local, embedded credentials (`http://trusted.com@attacker.tld/`), and non-HTTP protocols.

One case is worth calling out because a test caught it here rather than a person: **IPv4-mapped IPv6.** `::ffff:169.254.169.254` is the metadata endpoint wearing a v6 costume, and the WHATWG URL parser silently rewrites it to its compressed hex form `::ffff:a9fe:a9fe` before `hostname` is ever read. A check that only understands the dotted-quad spelling passes it straight through. Both spellings are decoded.

**Known limit, stated plainly:** these are checks on the *address literal or hostname*, so they do not stop DNS rebinding, where a hostname resolves to a public address at validation time and a private one at connect time. Closing that requires resolving first and pinning the connection to the resolved IP, which belongs at the socket layer rather than here.

### 2. Per-host rate limiting

Politeness is per-origin. A global limiter means one slow site throttles the entire crawl, and a per-host limiter means you are a good citizen to each server independently. Slots are reserved synchronously so concurrent workers queue rather than collide.

### 3. Retries with full jitter

Retries fire only on genuinely retryable conditions (408, 425, 429, 5xx, network errors), honor `Retry-After` when the server sends it, and otherwise back off exponentially with **full jitter**.

The jitter is not decoration. Undithered exponential backoff means every worker that tripped the same 429 retries in lockstep, and the retry storm rebuilds the burst that caused the throttle in the first place.

### 4. A size cap enforced while streaming

`Content-Length` is advisory. A server may omit it, and a broken or hostile one can understate it. So the ceiling is measured against bytes actually received and the read is abandoned the moment it trips, rather than being checked against a header that the sender controls.

## The fifth thing: the failure that does not throw

Every guard above handles an error. `FreshnessCanary` handles the one that isn't an error at all.

When a site changes its markup, a scraper does not crash. It matches nothing, returns zero rows, exits 0, and looks perfectly healthy on every dashboard you have. Data silently stops arriving, and you find out weeks later when someone asks why the numbers look thin. From the outside, **"ran fine, found nothing" and "has been broken since Tuesday" are the same observation.**

So yield is monitored as a first-class signal, with the tolerance a real crawl needs (a quiet day is not an outage, a streak of them is):

```ts
const canary = new FreshnessCanary({ zeroYieldRuns: 3, maxSilenceMs: 24 * 3600_000 });

canary.record({ source: 'letting-tabs', itemCount: 0, at: now });
canary.alerts(now);
// -> [{ source: 'letting-tabs', status: 'zero_yield',
//       detail: '3 consecutive runs returned 0 items' }]
```

`never_seen` is kept distinct from `stale` on purpose: a source that was never configured is an operator mistake, and a source that ran and produced nothing is a scraper mistake. They need different humans.

## API

```ts
import {
  politeFetch, FetchError, validateUrl, HostRateLimiter, FreshnessCanary,
} from '@portfolio/polite-fetch';

const res = await politeFetch('https://example.gov/bids', {
  userAgent: 'example-crawler/1.0 (+https://example.com/crawler)',
  minIntervalMs: 1000,   // per host
  maxRedirects: 5,       // every hop revalidated
  maxBytes: 5 * 1024 * 1024,
  maxRetries: 3,
});

res.status; // 200
res.body;   // string, guaranteed under maxBytes
res.hops;   // full redirect chain, each one validated
```

Failures are typed rather than stringly: `blocked`, `too_many_redirects`, `too_large`, `http_error`, `network`. A caller can retry a `network` failure, alert on a `blocked` one, and quietly record an `http_error`, without parsing a message.

## Tests

```sh
npm test
```

28 tests, no network. Notable cases: a public URL that redirects into cloud metadata, an IPv4-mapped IPv6 literal, a `Content-Length` that lies, backoff schedule and `Retry-After` precedence, a 404 that must *not* be retried, and a zero-yield streak that resets the moment real items return.
