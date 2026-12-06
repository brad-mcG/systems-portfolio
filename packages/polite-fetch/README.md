# polite-fetch

The HTTP layer a crawler actually needs. Four guards that each exist because of a specific way scrapers fail in real use, and one that exists because of the way they fail *without telling you*.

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

The address checks cover loopback, RFC1918, link-local (`169.254/16`, where cloud instance metadata lives), CGNAT, benchmarking and multicast space, IPv6 loopback, unique-local and link-local, embedded credentials (`http://trusted.com@attacker.tld/`), and non-HTTP protocols. Other IPv6 forms are not checked. Examples: IPv6 multicast, the old site-local range (`fec0::/10`), and addresses that carry an IPv4 address in other ways (NAT64 `64:ff9b::/96`, IPv4-compatible `::a.b.c.d`, IPv4-translated `::ffff:0:a.b.c.d`).

One case is worth calling out because a test caught it before a person did: **IPv4-mapped IPv6.** `::ffff:169.254.169.254` is the metadata endpoint wearing a v6 costume, and the WHATWG URL parser silently rewrites it to its compressed hex form `::ffff:a9fe:a9fe` before `hostname` is ever read. A check that only understands the dotted-quad spelling passes it straight through. Both spellings are decoded.

A trailing dot is dropped before a hostname is checked, because `localhost.` names the same host as `localhost`.

**Known limit, stated plainly: this does not resolve DNS.** `validateUrl` reads the URL text and nothing else. A hostname whose DNS record points at a private address passes the check, and the request then goes to that private address. It takes no trickery: an attacker's own domain with an A record of `169.254.169.254` is enough, and so is a wildcard DNS name such as `169.254.169.254.nip.io`. DNS rebinding, where a name answers with a public address the first time and a private one the next, gets through the same gap. The test suite pins this limit so it cannot be mistaken for covered ground.

Closing it needs a resolve step that this package does not have: look the name up, run every address it returns (A and AAAA) through the same range checks, then connect to the checked address itself while still sending the original hostname for TLS and the `Host` header, so the HTTP client cannot look the name up a second time and get a different answer. That lives in the connection layer (a custom lookup or dispatcher), below the `fetch` this package is handed. Until then, a crawler that takes URLs from outside should run on a network that cannot reach private ranges or the metadata endpoint.

### 2. Per-host rate limiting

Politeness is per-origin. A global limiter means one slow site throttles the entire crawl. A per-host limiter paces each server on its own. Slots are reserved synchronously, so concurrent callers queue and do not collide.

Pacing needs memory that outlives a single call, so **the limiter has to be shared**. Create one `HostRateLimiter` for the crawl and pass it to every `politeFetch` call:

```ts
const limiter = new HostRateLimiter(1000); // a slot per host every second

await politeFetch('https://example.gov/bids?page=1', { userAgent, limiter });
await politeFetch('https://example.gov/bids?page=2', { userAgent, limiter }); // waits its turn
```

Every call takes a slot, and so does every redirect hop. Retries are the one exception: a retry waits its jittered backoff (or the server's `Retry-After`) and takes no slot, so it can follow the failed attempt by less than the interval. That is deliberate. Holding a retry to the next slot would put every worker's retry at the same fixed offset and cancel the jitter described below.

Without a shared limiter each call makes a private one. That still spaces out the call's own redirect hops, but two separate calls to the same host are not paced against each other. The limiter keeps one small map entry per host and never evicts it. That is fine for a crawl over a known list of sources, and would need a sweep for a crawl across millions of hosts.

### 3. Retries with full jitter

Retries fire only on genuinely retryable conditions (408, 425, 429, 5xx, network errors), honor `Retry-After` when the server sends it, and otherwise back off exponentially with **full jitter**.

The jitter does real work. Undithered exponential backoff means every worker that tripped the same 429 retries in lockstep, and the retry storm rebuilds the burst that caused the throttle in the first place.

### 4. A size cap enforced while streaming

`Content-Length` is advisory. A server may omit it, and a broken or hostile one can understate it. So the ceiling is measured against bytes actually received, and the read is abandoned the moment it trips. A header that the sender controls is never trusted for this.

## The fifth thing: the failure that does not throw

Every guard above handles an error. `FreshnessCanary` handles the one that isn't an error at all.

When a site changes its markup, a scraper does not crash. It matches nothing, returns zero rows, exits 0, and looks perfectly healthy on every dashboard you have. Data silently stops arriving, and you find out weeks later when someone asks why the numbers look thin. From the outside, **"ran fine, found nothing" and "has been broken since Tuesday" are the same observation.**

So yield is monitored as a first-class signal, with the tolerance a real crawl needs (one quiet day is normal, a streak of them is an outage):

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

const limiter = new HostRateLimiter(1000); // make one, share it across calls

const res = await politeFetch('https://example.gov/bids', {
  userAgent: 'example-crawler/1.0 (+https://example.com/crawler)',
  limiter,               // per-host pacing across every call that shares it
  maxRedirects: 5,       // every hop revalidated
  maxBytes: 5 * 1024 * 1024,
  maxRetries: 3,
});

res.status; // 200
res.body;   // string, guaranteed under maxBytes
res.hops;   // full redirect chain, each one validated
```

Failures are typed: `blocked`, `too_many_redirects`, `too_large`, `http_error`, `network`. A caller can retry a `network` failure, alert on a `blocked` one, and quietly record an `http_error`, without parsing a message.

## Tests

```sh
npm test
```

No test touches the network. Notable cases: a public URL that redirects into cloud metadata, an IPv4-mapped IPv6 literal, `localhost.` with a trailing dot, a `Content-Length` that lies, backoff schedule and `Retry-After` precedence, a 404 that must *not* be retried, two calls to one host that share a limiter (the second waits) and two that do not (it does not), a retry that keeps its jitter next to a limiter, and a zero-yield streak that resets the moment real items return. One test pins the DNS limit above: a public name that points at a private address passes.
