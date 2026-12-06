import { describe, it, expect } from 'vitest';
import { validateUrl } from '../src/ssrf.js';

describe('validateUrl', () => {
  it('accepts ordinary public http and https urls', () => {
    for (const u of ['https://example.com/a?b=1', 'http://sub.example.co.uk/path']) {
      expect(validateUrl(u).ok, u).toBe(true);
    }
  });

  it('rejects non-http protocols', () => {
    for (const u of ['file:///etc/passwd', 'ftp://example.com', 'gopher://example.com']) {
      const v = validateUrl(u);
      expect(v.ok, u).toBe(false);
      if (!v.ok) expect(v.reason).toBe('protocol_not_http');
    }
  });

  it('rejects the cloud metadata address', () => {
    const v = validateUrl('http://169.254.169.254/latest/meta-data/');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('private_or_reserved_address');
  });

  it('rejects rfc1918, loopback, cgnat and broadcast literals', () => {
    const hosts = [
      '10.0.0.1',
      '172.16.4.4',
      '172.31.255.255',
      '192.168.1.1',
      '127.0.0.1',
      '0.0.0.0',
      '100.64.0.1',
      '192.0.0.1',
      '198.18.0.1',
      '255.255.255.255',
    ];
    for (const h of hosts) {
      const v = validateUrl('http://' + h + '/');
      expect(v.ok, h).toBe(false);
    }
  });

  it('still accepts public addresses that merely look adjacent to private ones', () => {
    // 192.0.78.1 sits outside 192.0.0.0/24. An earlier check blocked all of
    // 192.0.x.x, which is mostly ordinary public address space.
    for (const h of ['172.15.0.1', '172.32.0.1', '11.0.0.1', '169.253.0.1', '100.63.0.1', '192.0.78.1']) {
      expect(validateUrl('http://' + h + '/').ok, h).toBe(true);
    }
  });

  it('rejects loopback hostnames, not just loopback addresses', () => {
    for (const h of ['localhost', 'api.localhost', 'printer.local', 'db.internal']) {
      const v = validateUrl('http://' + h + '/');
      expect(v.ok, h).toBe(false);
      if (!v.ok) expect(v.reason).toBe('loopback_hostname');
    }
  });

  it('rejects a loopback hostname written with a trailing dot', () => {
    // "localhost." is the same name to a resolver as "localhost".
    for (const h of ['localhost.', 'api.localhost.', 'printer.local.', 'db.internal.']) {
      const v = validateUrl('http://' + h + '/');
      expect(v.ok, h).toBe(false);
      if (!v.ok) expect(v.reason).toBe('loopback_hostname');
    }
  });

  it('KNOWN LIMIT: does not resolve DNS, so a public name that points at a private address passes', () => {
    // nip.io answers a name of this form with the address written inside it, so
    // this hostname resolves to the cloud metadata address. Nothing here looks
    // it up. The README says what closing this gap needs.
    expect(validateUrl('http://169.254.169.254.nip.io/latest/meta-data/').ok).toBe(true);
  });

  it('rejects ipv6 loopback, unique-local and link-local', () => {
    for (const h of ['[::1]', '[fc00::1]', '[fd12:3456::1]', '[fe80::1]']) {
      expect(validateUrl('http://' + h + '/').ok, h).toBe(false);
    }
  });

  it('rejects an ipv4-mapped ipv6 literal smuggling a reserved address', () => {
    // ::ffff:169.254.169.254 is the metadata endpoint wearing a v6 costume.
    const v = validateUrl('http://[::ffff:169.254.169.254]/');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('private_or_reserved_address');
  });

  it('rejects credentials embedded in the url', () => {
    // http://trusted.com@evil.tld/ reads as trusted.com to a human skimming it.
    const v = validateUrl('http://example.com@attacker.tld/');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('credentials_in_url');
  });

  it('rejects unparseable input', () => {
    const v = validateUrl('not a url');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('unparseable');
  });
});
