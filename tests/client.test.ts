import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockAgent } from 'undici';
import { McpToolError, withCallSignal } from '@chrischall/mcp-utils';
import { AccessoClient, KNOWN_TRACKER_HOSTS, isAccessoUrl, redactUrl } from '../src/client.js';
import * as lib from '../src/lib.js';
import { ORDER_HTML, EXPIRED_HTML, HOST, TICKET_URL, fakeFetch, mockTracker } from './helpers.js';

const orderRoutes = { [HOST]: { body: ORDER_HTML } };

describe('isAccessoUrl', () => {
  it.each([
    [`${HOST}/tickets/v1/accesso155`, true],
    ['https://accessoticketing.com/x', true],
    ['https://whitewater.secure.na3.accessoticketing.com/', true],
    // The URL carries the order token: never sent in cleartext as-is.
    [`http://media-engine.na3.accessoticketing.com/tickets/v1/accesso155`, false],
    // The guard is a security boundary: these are what an SSRF attempt looks like.
    ['https://evil.com/', false],
    ['https://accessoticketing.com.evil.com/', false],
    ['http://169.254.169.254/latest/meta-data/', false],
    ['file:///etc/passwd', false],
    ['not a url', false],
  ])('%s -> %s', (url, expected) => {
    expect(isAccessoUrl(url)).toBe(expected);
  });
});

describe('toAccessoHttps (library export)', () => {
  // isAccessoUrl is https-only since the cleartext-token fix; library callers
  // that accepted http accesso links need an http-tolerant check that still
  // never hands back a cleartext URL.
  it.each([
    [`${HOST}/tickets/v1/accesso155`, `${HOST}/tickets/v1/accesso155`],
    [
      'http://media-engine.na3.accessoticketing.com/tickets/v1/accesso155?oToken=A1:X',
      'https://media-engine.na3.accessoticketing.com/tickets/v1/accesso155?oToken=A1:X',
    ],
    ['http://accessoticketing.com/x', 'https://accessoticketing.com/x'],
    ['https://evil.com/', null],
    ['http://accessoticketing.com.evil.com/', null],
    ['http://169.254.169.254/latest/meta-data/', null],
    ['file:///etc/passwd', null],
    ['not a url', null],
  ])('%s -> %s', (url, expected) => {
    expect(lib.toAccessoHttps(url)).toBe(expected);
  });

  it('accepts exactly the URLs isAccessoUrl accepts once upgraded', () => {
    const http = 'http://media-engine.na3.accessoticketing.com/tickets/v1/accesso155';
    expect(lib.isAccessoUrl(http)).toBe(false);
    expect(lib.isAccessoUrl(lib.toAccessoHttps(http) as string)).toBe(true);
  });
});

describe('redactUrl', () => {
  it('removes the order tokens that grant the tickets', () => {
    const out = redactUrl(TICKET_URL);
    expect(out).not.toContain('A1:TOK');
    expect(out).not.toContain('A1:CTOK');
    expect(out).toContain('oToken=REDACTED');
  });

  it('still redacts token-shaped text in something that is not a URL', () => {
    expect(redactUrl('junk A1:SECRETVALUE here')).toBe('junk A1:REDACTED here');
  });

  it('redacts the order token in a Google Wallet endpoint PATH (fleet-audit#1202)', () => {
    const out = redactUrl(`${HOST}/google-wallet/v1/accesso155/A1:TOKSECRET/900001`);
    expect(out).not.toContain('TOKSECRET');
    expect(out).toBe(`${HOST}/google-wallet/v1/accesso155/REDACTED/900001`);
  });

  it('redacts a token-shaped segment on any other path too', () => {
    expect(redactUrl(`${HOST}/passes/A1:TOKSECRET/x`)).toBe(`${HOST}/passes/REDACTED/x`);
  });

  it('redacts a token-shaped path segment even when it is percent-encoded', () => {
    const out = redactUrl(`${HOST}/google-wallet/v1/accesso155/A1%3ATOKSECRET/900001`);
    expect(out).not.toContain('TOKSECRET');
  });
});

describe('resolveTicketUrl', () => {
  it('prefers the argument', () => {
    expect(new AccessoClient().resolveTicketUrl(TICKET_URL)).toBe(TICKET_URL);
  });

  it('falls back to ACCESSO_TICKET_URL', () => {
    vi.stubEnv('ACCESSO_TICKET_URL', TICKET_URL);
    const c = new AccessoClient();
    expect(c.hasDefaultUrl).toBe(true);
    expect(c.resolveTicketUrl()).toBe(TICKET_URL);
  });

  it('reports a missing link as configuration, not a crash', () => {
    const c = new AccessoClient();
    expect(c.hasDefaultUrl).toBe(false);
    // The actionable half lives in `hint`, which createMcpServer surfaces.
    try {
      c.resolveTicketUrl();
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(McpToolError);
      expect((err as McpToolError).message).toMatch(/No accesso ticket link/);
      expect((err as McpToolError).hint).toMatch(/ACCESSO_TICKET_URL/);
    }
  });

  it('refuses a non-accesso URL', () => {
    expect(() => new AccessoClient().resolveTicketUrl('https://evil.com/x')).toThrow(/non-accesso/i);
  });

  it('upgrades a plain-http accesso link to https rather than sending the token in cleartext', () => {
    const http = TICKET_URL.replace('https:', 'http:');
    expect(new AccessoClient().resolveTicketUrl(http)).toBe(TICKET_URL);
  });
});

describe('getOrder', () => {
  it('parses a live order page', async () => {
    const c = new AccessoClient({ fetch: fakeFetch(orderRoutes) });
    const order = await c.getOrder(TICKET_URL);
    expect(order.orderNumber).toBe('90000001');
    expect(order.tickets).toHaveLength(12);
    expect(order.tickets[0]!.googleWalletUrl).toContain('/google-wallet/v1/accesso155/A1:TOK/900001');
  });

  it('calls an expired link expired, even though accesso answers 200', async () => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { status: 200, body: EXPIRED_HTML } }) });
    await expect(c.getOrder(TICKET_URL)).rejects.toThrow(/expired or invalid/i);
  });

  it('distinguishes layout drift from an expired link', async () => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { body: '<html><body>hi</body></html>' } }) });
    await expect(c.getOrder(TICKET_URL)).rejects.toThrow(/No tickets found/i);
    await expect(c.getOrder(TICKET_URL)).rejects.toMatchObject({
      hint: expect.stringMatching(/layout may have changed/i),
    });
  });

  it('surfaces an HTTP error with the tokens stripped', async () => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { status: 404 } }) });
    await expect(c.getOrder(TICKET_URL)).rejects.toThrow(/HTTP 404/);
    await expect(c.getOrder(TICKET_URL)).rejects.not.toThrow(/A1:TOK/);
  });

  it('gives a different hint for a server error than a bad path', async () => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { status: 500 } }) });
    await expect(c.getOrder(TICKET_URL)).rejects.toMatchObject({
      hint: expect.stringMatching(/revoked/i),
    });
  });

  it('fetches a plain-http accesso link over https', async () => {
    const seen: string[] = [];
    const inner = fakeFetch(orderRoutes);
    const c = new AccessoClient({
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        seen.push(String(u));
        return inner(u, init);
      }) as typeof globalThis.fetch,
    });
    const order = await c.getOrder(TICKET_URL.replace('https:', 'http:'));
    expect(seen).toEqual([TICKET_URL]);
    expect(order.tickets[0]!.googleWalletUrl).toMatch(/^https:/);
  });

  describe('redirects (each hop must stay on the accesso apex)', () => {
    const OTHER = 'https://media-engine.eu1.accessoticketing.com';
    const MOVED = `${OTHER}/tickets/v1/accesso155?oToken=A1:TOK&cToken=A1:CTOK`;

    function recording(routes: Parameters<typeof fakeFetch>[0]) {
      const seen: { url: string; redirect?: RequestRedirect }[] = [];
      const inner = fakeFetch(routes);
      const fetch = (async (u: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ url: String(u), redirect: init?.redirect });
        return inner(u, init);
      }) as typeof globalThis.fetch;
      return { seen, fetch };
    }

    it('never lets fetch follow a redirect on its own', async () => {
      const { seen, fetch } = recording(orderRoutes);
      await new AccessoClient({ fetch }).getOrder(TICKET_URL);
      expect(seen).toEqual([{ url: TICKET_URL, redirect: 'manual' }]);
    });

    it('follows a redirect that stays on accesso, and parses against the final URL', async () => {
      const { seen, fetch } = recording({
        [HOST]: { status: 302, headers: { location: MOVED } },
        [OTHER]: { body: ORDER_HTML },
      });
      const order = await new AccessoClient({ fetch }).getOrder(TICKET_URL);
      expect(seen.map((s) => s.url)).toEqual([TICKET_URL, MOVED]);
      expect(order.tickets[0]!.googleWalletUrl!.startsWith(`${OTHER}/google-wallet/`)).toBe(true);
    });

    it('refuses a redirect off the accesso apex before fetching it', async () => {
      const { seen, fetch } = recording({
        [HOST]: { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
      });
      await expect(new AccessoClient({ fetch }).getOrder(TICKET_URL)).rejects.toThrow(/non-accesso/i);
      expect(seen.map((s) => s.url)).toEqual([TICKET_URL]);
    });

    it('upgrades a redirect to plain-http accesso to https', async () => {
      const { seen, fetch } = recording({
        [HOST]: { status: 301, headers: { location: MOVED.replace('https:', 'http:') } },
        [OTHER]: { body: ORDER_HTML },
      });
      await new AccessoClient({ fetch }).getOrder(TICKET_URL);
      expect(seen.map((s) => s.url)).toEqual([TICKET_URL, MOVED]);
    });

    it('treats a redirect with no location as an HTTP error', async () => {
      const { fetch } = recording({ [HOST]: { status: 302 } });
      await expect(new AccessoClient({ fetch }).getOrder(TICKET_URL)).rejects.toThrow(/HTTP 302/);
    });

    it('gives up rather than looping forever', async () => {
      const { fetch } = recording({ [HOST]: { status: 302, headers: { location: TICKET_URL } } });
      await expect(new AccessoClient({ fetch }).getOrder(TICKET_URL)).rejects.toThrow(/redirects/i);
    });

    it('makes at most 10 requests (MAX_REDIRECTS) before giving up', async () => {
      const { seen, fetch } = recording({ [HOST]: { status: 302, headers: { location: TICKET_URL } } });
      await expect(new AccessoClient({ fetch }).getOrder(TICKET_URL)).rejects.toThrow(/exceeded 10 redirects/i);
      expect(seen).toHaveLength(10);
    });

    it('cancels a redirect hop\'s body instead of leaving it open', async () => {
      const hop = new Response('moved', { status: 302, headers: { location: MOVED } });
      const fetch = (async (u: RequestInfo | URL) =>
        String(u) === TICKET_URL ? hop : new Response(ORDER_HTML)) as typeof globalThis.fetch;
      await new AccessoClient({ fetch }).getOrder(TICKET_URL);
      expect(hop.bodyUsed).toBe(true);
    });
  });

  it('falls back to the requested URL when the response reports none', async () => {
    const fetchNoUrl = (async () =>
      ({
        ok: true,
        status: 200,
        url: '',
        headers: new Headers(),
        text: async () => ORDER_HTML,
        json: async () => ({}),
      }) as unknown as Response) as typeof globalThis.fetch;
    const c = new AccessoClient({ fetch: fetchNoUrl });
    const order = await c.getOrder(TICKET_URL);
    expect(order.tickets[0]!.googleWalletUrl).toContain('A1:TOK');
  });

  it('wraps a network failure', async () => {
    const c = new AccessoClient({
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof globalThis.fetch,
    });
    await expect(c.getOrder(TICKET_URL)).rejects.toThrow(/Could not reach accesso/);
  });
});

describe('resolveLink', () => {
  // Tracker hops go through mcp-utils netguard fetchPublic (fleet-audit#1203);
  // tests hand it an undici MockAgent through the trackerDispatcher seam.
  const TRACK = 'https://track.example.com';
  // track.example.com stands in for a venue's own tracking domain, allowed
  // through ACCESSO_TRACKER_HOSTS like a real deployment would.
  beforeEach(() => {
    vi.stubEnv('ACCESSO_TRACKER_HOSTS', 'track.example.com');
  });

  it('returns an accesso URL unchanged, without a request', async () => {
    const { dispatcher, seen } = mockTracker({});
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink(TICKET_URL)).toEqual({ url: TICKET_URL, hops: 0 });
    expect(seen).toEqual([]);
  });

  it('follows a tracker to the accesso link it wraps', async () => {
    const { dispatcher } = mockTracker({
      [`${TRACK}/a`]: { status: 302, headers: { location: '/next' } },
      [`${TRACK}/next`]: { status: 302, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink(`${TRACK}/a`)).toEqual({ url: TICKET_URL, hops: 2 });
  });

  it('returns a plain-http accesso link as https, without fetching it in cleartext', async () => {
    const { dispatcher, seen } = mockTracker({
      [TRACK]: { status: 302, headers: { location: TICKET_URL.replace('https:', 'http:') } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink(`${TRACK}/a`)).toEqual({ url: TICKET_URL, hops: 1 });
    expect(seen).toEqual([`${TRACK}/a`]);
  });

  it('reports a chain that never reaches accesso', async () => {
    const { dispatcher } = mockTracker({ [TRACK]: { status: 418, body: 'teapot' } });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    const err = await c.resolveLink(`${TRACK}/a`).catch((e: Error) => e);
    expect(String(err)).toMatch(/did not lead/i);
    // The upstream status is not echoed: it would turn the tool into a port/host probe.
    expect(String(err)).not.toMatch(/418/);
  });

  it('reports an empty final page as not leading to accesso', async () => {
    const { dispatcher } = mockTracker({ [TRACK]: { status: 200 } });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/did not lead/i);
  });

  it('refuses to follow a redirect to a non-HTTP scheme', async () => {
    const { dispatcher } = mockTracker({ [TRACK]: { status: 302, headers: { location: 'javascript:alert(1)' } } });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/non-HTTP scheme/i);
  });

  it('gives up rather than looping forever', async () => {
    const { dispatcher } = mockTracker({ [TRACK]: { status: 302, headers: { location: `${TRACK}/again` } } });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/redirects/i);
  });

  it('makes at most 10 non-accesso requests (MAX_REDIRECTS) before giving up', async () => {
    const { dispatcher, seen } = mockTracker({ [TRACK]: { status: 302, headers: { location: `${TRACK}/again` } } });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/exceeded 10 redirects/i);
    expect(seen).toHaveLength(10);
  });

  it('refuses to fetch a private, local or IP-literal first hop (SSRF guard)', async () => {
    const { dispatcher, seen } = mockTracker({});
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:8080/',
      'http://10.0.0.1/',
      'http://intranet/',
      'https://printer.local/',
      'https://93.184.215.14/',
    ]) {
      await expect(c.resolveLink(url)).rejects.toThrow(/private, local or IP-address/i);
    }
    expect(seen).toEqual([]);
  });

  it('refuses a tracker whose name resolves to a private address, at connect', async () => {
    // No dispatcher injected: the production path. The public-only dispatcher
    // resolves the name itself and refuses the connection, so there is one
    // resolution and nothing to rebind between a check and the connect.
    let calls = 0;
    const c = new AccessoClient({
      lookup: async () => {
        calls += 1;
        return ['127.0.0.1'];
      },
    });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/private, local or IP-address/i);
    expect(calls).toBe(1);
  });

  it('refuses a redirect into the internal network before fetching it', async () => {
    const { dispatcher, seen } = mockTracker({
      [TRACK]: { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/private, local or IP-address/i);
    expect(seen).toEqual([`${TRACK}/a`]);
  });

  it('wraps a network failure while following', async () => {
    // Unrouted origin + net connect disabled: the request fails in transport.
    const { dispatcher } = mockTracker({ 'https://other.example.com': {} });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink(`${TRACK}/a`)).rejects.toThrow(/Could not follow/);
  });
});

describe('resolveLink tracker-host allowlist', () => {
  const EVIL = 'https://evil.example.net';

  beforeEach(() => {
    vi.stubEnv('ACCESSO_TRACKER_HOSTS', '');
  });

  it('refuses a first host that is not a known tracker, without requesting it', async () => {
    const { dispatcher, seen } = mockTracker({ [EVIL]: { status: 302, headers: { location: TICKET_URL } } });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    const err = await c.resolveLink(`${EVIL}/a`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect(String(err)).toMatch(/evil\.example\.net/);
    expect(String(err)).toMatch(/not a known email click-tracking or link-shortener host/i);
    expect((err as McpToolError).hint).toMatch(/ACCESSO_TRACKER_HOSTS/);
    expect(seen).toEqual([]);
  });

  it('follows a listed tracker host', async () => {
    const { dispatcher, seen } = mockTracker({
      'https://sendgrid.net': { status: 302, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink('https://sendgrid.net/ls/click?upn=x')).toEqual({ url: TICKET_URL, hops: 1 });
    expect(seen).toEqual(['https://sendgrid.net/ls/click?upn=x']);
  });

  it('follows a subdomain of a listed tracker host', async () => {
    const { dispatcher } = mockTracker({
      'https://u123.ct.sendgrid.net': { status: 302, headers: { location: 'https://bit.ly/x' } },
      'https://bit.ly': { status: 301, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink('https://u123.ct.sendgrid.net/ls/click?upn=x')).toEqual({ url: TICKET_URL, hops: 2 });
  });

  it.each(['https://evilsendgrid.net', 'https://sendgrid.net.evil.com', 'https://xbit.ly'])(
    'refuses the lookalike %s',
    async (origin) => {
      const { dispatcher, seen } = mockTracker({ [origin]: { status: 302, headers: { location: TICKET_URL } } });
      const c = new AccessoClient({ trackerDispatcher: dispatcher });
      await expect(c.resolveLink(`${origin}/a`)).rejects.toThrow(/not a known email click-tracking/i);
      expect(seen).toEqual([]);
    },
  );

  it('refuses a redirect to a host that is not a known tracker, before requesting it', async () => {
    const { dispatcher, seen } = mockTracker({
      'https://sendgrid.net': { status: 302, headers: { location: `${EVIL}/next` } },
      [EVIL]: { status: 302, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    await expect(c.resolveLink('https://sendgrid.net/a')).rejects.toThrow(/evil\.example\.net/);
    expect(seen).toEqual(['https://sendgrid.net/a']);
  });

  it("allows Google's redirector only on www.google.com/url", async () => {
    const { dispatcher, seen } = mockTracker({
      'https://www.google.com': { status: 302, headers: { location: TICKET_URL } },
      'https://maps.google.com': { status: 302, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink('https://www.google.com/url?q=x')).toEqual({ url: TICKET_URL, hops: 1 });
    await expect(c.resolveLink('https://www.google.com/search?q=x')).rejects.toThrow(/not a known/i);
    await expect(c.resolveLink('https://maps.google.com/url?q=x')).rejects.toThrow(/not a known/i);
    await expect(c.resolveLink('https://google.com/url?q=x')).rejects.toThrow(/not a known/i);
    expect(seen).toEqual(['https://www.google.com/url?q=x']);
  });

  it('extends the list with ACCESSO_TRACKER_HOSTS (trimmed, any case, exact or subdomain)', async () => {
    vi.stubEnv('ACCESSO_TRACKER_HOSTS', ' Example.ORG , whitewater.org.,');
    const { dispatcher } = mockTracker({
      'https://link.whitewater.org': { status: 302, headers: { location: 'https://example.org/b' } },
      'https://example.org': { status: 302, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink('https://link.whitewater.org/a')).toEqual({ url: TICKET_URL, hops: 2 });
  });

  it('treats a trailing dot on the link host like the bare name', async () => {
    vi.stubEnv('ACCESSO_TRACKER_HOSTS', 'whitewater.org');
    const { dispatcher } = mockTracker({
      'https://link.whitewater.org.': { status: 302, headers: { location: TICKET_URL } },
    });
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink('https://link.whitewater.org./a')).toEqual({ url: TICKET_URL, hops: 1 });
  });

  it.each(['http://example.org', '10.0.0.1', 'localhost', 'exa mple.org', '*.example.org', 'example..org'])(
    'refuses an invalid ACCESSO_TRACKER_HOSTS entry (%s) without requesting anything',
    async (entry) => {
      vi.stubEnv('ACCESSO_TRACKER_HOSTS', `sendgrid.net,${entry}`);
      const { dispatcher, seen } = mockTracker({
        'https://sendgrid.net': { status: 302, headers: { location: TICKET_URL } },
      });
      const c = new AccessoClient({ trackerDispatcher: dispatcher });
      const err = await c.resolveLink('https://sendgrid.net/a').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpToolError);
      expect(String(err)).toMatch(/ACCESSO_TRACKER_HOSTS/);
      expect(seen).toEqual([]);
    },
  );

  it('still returns an accesso link with no tracker hosts configured', async () => {
    const { dispatcher, seen } = mockTracker({});
    const c = new AccessoClient({ trackerDispatcher: dispatcher });
    expect(await c.resolveLink(TICKET_URL)).toEqual({ url: TICKET_URL, hops: 0 });
    expect(seen).toEqual([]);
  });

  it('keeps the built-in list to lower-case domain names', () => {
    expect(KNOWN_TRACKER_HOSTS.length).toBeGreaterThan(10);
    for (const entry of KNOWN_TRACKER_HOSTS) {
      expect(entry.domain).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
    }
  });
});

describe('getWalletSaveUrl', () => {
  const wallet = `${HOST}/google-wallet/v1/accesso155/A1:TOK/900001`;

  it('turns the pass endpoint into a Google save link', async () => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { json: { jwt: 'JWT123' } } }) });
    expect(await c.getWalletSaveUrl(wallet)).toBe('https://pay.google.com/gp/v/save/JWT123');
  });

  it.each([[{}], [{ jwt: '' }]])('reports a merchant with no pass (%j)', async (json) => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { json } }) });
    await expect(c.getWalletSaveUrl(wallet)).rejects.toThrow(/did not return a Google Wallet pass/);
  });

  it.each([
    ['an HTML page', '<html><body>Something went wrong</body></html>'],
    ['an empty body', ''],
    ['JSON null', 'null'],
    ['a JSON array', '["JWT123"]'],
  ])('reports %s at HTTP 200 as no pass, not a raw parse error', async (_label, body) => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { body } }) });
    const err = await c.getWalletSaveUrl(wallet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect(String(err)).toMatch(/did not return a Google Wallet pass/);
  });

  it.each([404, 500, 503])('keeps the order token out of the error when the wallet endpoint answers %i', async (status) => {
    const c = new AccessoClient({ fetch: fakeFetch({ [HOST]: { status } }) });
    const err = await c.getWalletSaveUrl(wallet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect(String(err)).toMatch(new RegExp(`HTTP ${status}`));
    expect(JSON.stringify({ m: String(err), h: (err as McpToolError).hint })).not.toContain('A1:TOK');
  });

  it('keeps the order token out of the error when the wallet endpoint is unreachable', async () => {
    const fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof globalThis.fetch;
    const err = await new AccessoClient({ fetch }).getWalletSaveUrl(wallet).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Could not reach accesso/);
    expect(String(err)).not.toContain('A1:TOK');
  });

  it('keeps the order token out of the redirect-cap error', async () => {
    const fetch = fakeFetch({ [HOST]: { status: 302, headers: { location: wallet } } });
    const err = await new AccessoClient({ fetch }).getWalletSaveUrl(wallet).catch((e: unknown) => e);
    expect(String(err)).toMatch(/redirects/i);
    expect(String(err)).not.toContain('A1:TOK');
  });

  it('refuses a wallet URL off the accesso apex', async () => {
    const c = new AccessoClient({ fetch: fakeFetch({}) });
    await expect(c.getWalletSaveUrl('https://evil.com/jwt')).rejects.toThrow(/non-accesso/i);
  });
});

describe('timeouts and cancellation', () => {
  /** A fetch that never answers until its signal fires, recording each init. */
  function stalled() {
    const inits: (RequestInit | undefined)[] = [];
    const fetch = ((_u: RequestInfo | URL, init?: RequestInit) => {
      inits.push(init);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    }) as typeof globalThis.fetch;
    return { inits, fetch };
  }

  it('gives up on a stalled accesso fetch after the timeout', async () => {
    const { inits, fetch } = stalled();
    const c = new AccessoClient({ fetch, timeoutMs: 20 });
    const err = await c.getOrder(TICKET_URL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect(String(err)).toMatch(/Could not reach accesso/);
    expect((err as McpToolError).hint).toMatch(/in time|cancelled/i);
    expect(inits[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('gives up on a stalled click-tracker after the timeout', async () => {
    vi.stubEnv('ACCESSO_TRACKER_HOSTS', 'track.example.com');
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://track.example.com')
      .intercept({ path: '/a' })
      .reply(302, '', { headers: { location: '/b' } })
      .delay(500);
    const c = new AccessoClient({ trackerDispatcher: agent, timeoutMs: 20 });
    const err = await c.resolveLink('https://track.example.com/a').catch((e: unknown) => e);
    expect(String(err)).toMatch(/Could not follow/);
    expect((err as McpToolError).hint).toMatch(/in time|cancelled/i);
  });

  it("stops fetching when the caller cancels the tool call", async () => {
    const { inits, fetch } = stalled();
    const c = new AccessoClient({ fetch });
    const caller = new AbortController();
    const pending = withCallSignal(caller.signal, () => c.getOrder(TICKET_URL)).catch((e: unknown) => e);
    await vi.waitFor(() => expect(inits).toHaveLength(1));
    caller.abort();
    expect(String(await pending)).toMatch(/Could not reach accesso/);
    expect(inits[0]!.signal!.aborted).toBe(true);
  });

  it('defaults to a bounded timeout', async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const inner = fakeFetch(orderRoutes);
    const c = new AccessoClient({
      fetch: (async (u: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init?.signal);
        return inner(u, init);
      }) as typeof globalThis.fetch,
    });
    await c.getOrder(TICKET_URL);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });
});
