/**
 * URL validation for outbound crawler requests.
 *
 * The point of this module is not the allowlist of private ranges (everyone has
 * one). It is that the check has to run on EVERY hop of a redirect chain, not
 * just the URL you were handed. See `fetch.ts`.
 *
 * What it does NOT do: resolve DNS. It reads the URL text and nothing else. A
 * hostname whose DNS record points at a private address (an attacker's own
 * domain with an A record of 169.254.169.254, or a wildcard DNS name such as
 * 169.254.169.254.nip.io) passes this check, and the request then goes to the
 * private address. Closing that needs a resolve step: look the name up, run
 * every address it returns through the same range checks, then connect to the
 * checked address itself, so the HTTP client cannot look the name up a second
 * time and get a different answer. That belongs in the connection layer, below
 * the `fetch` this package is handed. See the README.
 */

export type RejectReason =
  | 'unparseable'
  | 'protocol_not_http'
  | 'credentials_in_url'
  | 'private_or_reserved_address'
  | 'loopback_hostname';

export type UrlVerdict =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: RejectReason; detail: string };

const LOOPBACK_NAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i;

/** IPv4 literal -> the four octets, or null if it is not a dotted-quad literal. */
function ipv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Reserved IPv4 space we refuse to crawl. Beyond the obvious RFC1918 ranges,
 * 169.254.0.0/16 is the one that actually matters in practice: it is where
 * cloud instance-metadata services live, and it is the usual target of an SSRF.
 */
function isReservedIpv4(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0) return true;                      // 0.0.0.0/8   this network
  if (a === 10) return true;                     // 10/8        private
  if (a === 127) return true;                    // 127/8       loopback
  if (a === 169 && b === 254) return true;       // 169.254/16  link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 private
  if (a === 192 && b === 168) return true;       // 192.168/16  private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0/24 IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmarking
  if (a >= 224) return true;                     // multicast + reserved + broadcast
  return false;
}

function isReservedIpv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '::1' || h === '::') return true;
  // IPv4-mapped addresses smuggle a v4 target through a v6 literal. Both forms
  // have to be decoded: the WHATWG URL parser rewrites ::ffff:169.254.169.254
  // into its compressed hex form ::ffff:a9fe:a9fe before hostname is read, so a
  // check that only understands the dotted-quad spelling passes it straight through.
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (mappedDotted) {
    const o = ipv4Octets(mappedDotted[1]!);
    return o ? isReservedIpv4(o) : true;
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isReservedIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  if (/^f[cd]/.test(h)) return true; // fc00::/7 unique local
  if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link local
  return false;
}

/** Validate a single URL. Call this on the initial URL and on every redirect target. */
export function validateUrl(raw: string): UrlVerdict {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'unparseable', detail: raw };
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: 'protocol_not_http', detail: u.protocol };
  }
  // http://user:pass@host is a classic way to make a hostile URL read as friendly.
  if (u.username || u.password) {
    return { ok: false, reason: 'credentials_in_url', detail: u.host };
  }

  // A trailing dot names the same host ("localhost." resolves like "localhost"),
  // so drop it before matching, or the dotted spelling walks past the name check.
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (LOOPBACK_NAMES.test(host)) {
    return { ok: false, reason: 'loopback_hostname', detail: host };
  }

  const v4 = ipv4Octets(host);
  if (v4 && isReservedIpv4(v4)) {
    return { ok: false, reason: 'private_or_reserved_address', detail: host };
  }
  if (host.includes(':') && isReservedIpv6(host)) {
    return { ok: false, reason: 'private_or_reserved_address', detail: host };
  }

  return { ok: true, url: u.toString(), host };
}
