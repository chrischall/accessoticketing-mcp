import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlobStore, type BlobStore } from '@chrischall/mcp-utils/export';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { AccessoClient } from '../src/client.js';
import { NoFileIO, DiskFileIO } from '../src/io.js';
import { registerTicketTools } from '../src/tools/tickets.js';
import { ORDER_HTML, HOST, TICKET_URL, fakeFetch, mockTracker } from './helpers.js';
import type { Dispatcher } from 'undici';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WALLET_JWT = { jwt: 'JWT123' };

function harness(
  opts: {
    fetch?: typeof globalThis.fetch;
    trackerDispatcher?: Dispatcher;
    io?: DiskFileIO | NoFileIO;
    maxInlineBytes?: number;
    store?: BlobStore | null;
  } = {},
) {
  const client = new AccessoClient({
    ...(opts.trackerDispatcher ? { trackerDispatcher: opts.trackerDispatcher } : {}),
    fetch:
      opts.fetch ??
      fakeFetch({
        [`${HOST}/google-wallet`]: { json: WALLET_JWT },
        [HOST]: { body: ORDER_HTML },
      }),
  });
  const io = opts.io ?? new NoFileIO();
  return createTestHarness((server) =>
    registerTicketTools(server, {
      client,
      io,
      ...(opts.maxInlineBytes !== undefined ? { maxInlineBytes: opts.maxInlineBytes } : {}),
      ...(opts.store !== undefined ? { store: opts.store } : {}),
    }),
  );
}

const text = (r: CallToolResult) => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('');

describe('tool surface', () => {
  it('registers the documented tools', async () => {
    const h = await harness();
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'accesso_get_order',
      'accesso_get_ticket',
      'accesso_get_wallet_passes',
      'accesso_healthcheck',
      'accesso_resolve_link',
      'accesso_save_barcodes',
    ]);

    const getTicket = tools.find((tool) => tool.name === 'accesso_get_ticket');
    expect(getTicket?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        index: { type: 'integer', description: 'Ticket index, from accesso_get_order.' },
      },
      required: ['index'],
    });
    await h.close();
  });

  it('does not call accesso_save_barcodes read-only, because it writes files', async () => {
    // readOnlyHint:true lets hosts run a tool unprompted; this one creates
    // directories and PNGs on the user's disk.
    const h = await harness();
    const { tools } = await h.client.listTools();
    const save = tools.find((tool) => tool.name === 'accesso_save_barcodes');
    expect(save?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const tool of tools.filter((t) => t.name !== 'accesso_save_barcodes')) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
    await h.close();
  });

  // Fleet invariants, read off the REGISTERED tools rather than a hand-kept
  // list, so a tool added later is checked without anyone remembering to.
  // destructiveHint DEFAULTS TO TRUE when readOnlyHint is false, so a write
  // that forgets it publishes as destructive and nothing else fails.
  it('sets an explicit boolean destructiveHint on every write, and no read claims destructive', async () => {
    const h = await harness();
    const { tools } = await h.client.listTools();
    expect(tools.filter((t) => typeof t.annotations?.readOnlyHint !== 'boolean').map((t) => t.name)).toEqual([]);
    expect(
      tools
        .filter((t) => t.annotations?.readOnlyHint === false && typeof t.annotations?.destructiveHint !== 'boolean')
        .map((t) => t.name),
    ).toEqual([]);
    expect(
      tools
        .filter((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === true)
        .map((t) => t.name),
    ).toEqual([]);
    expect(tools.filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name)).toEqual([]);
    await h.close();
  });

  it('lists exactly the served tools in manifest.json', async () => {
    const h = await harness();
    const { tools } = await h.client.listTools();
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifest.json'), 'utf8')) as {
      tools: { name: string }[];
    };
    expect(manifest.tools.map((t) => t.name).sort()).toEqual(tools.map((t) => t.name).sort());
    await h.close();
  });
});

describe('accesso_get_order', () => {
  it('returns the order and every admission', async () => {
    const h = await harness();
    const out = parseToolResult<{ orderNumber: string; tickets: unknown[] }>(
      await h.callTool('accesso_get_order', { url: TICKET_URL }),
    );
    expect(out.orderNumber).toBe('90000001');
    expect(out.tickets).toHaveLength(12);
    await h.close();
  });

  // The slim rung is what an unqualified call now gets. This is the assertion
  // that would fail if the default ever silently flipped back to the full
  // record — the failure mode the rollout exists to prevent, since a caller who
  // has to ask for the efficiency is the one least able to know it exists.
  it('projects compact when no view is given', async () => {
    const h = await harness();
    const out = parseToolResult<{ tickets: Record<string, unknown>[] }>(
      await h.callTool('accesso_get_order', { url: TICKET_URL }),
    );
    expect(out.tickets[0]).not.toHaveProperty('instructions');
    expect(out.tickets[0]).toHaveProperty('participant');
    await h.close();
  });

  // The other rung, asserted through the `view` parameter itself. The old test
  // passed a `compact: true` field that no longer exists in the schema: it was
  // dropped silently and the response was the default rung either way, so the
  // test passed while exercising nothing. `view: 'full'` is the only spelling
  // that can actually move the projection now.
  it('returns the whole record on view: full', async () => {
    const h = await harness();
    const out = parseToolResult<{ tickets: Record<string, unknown>[] }>(
      await h.callTool('accesso_get_order', { url: TICKET_URL, view: 'full' }),
    );
    expect(out.tickets[0]).toHaveProperty('instructions');
    await h.close();
  });

  it('includes terms only on request', async () => {
    const h = await harness();
    const withTerms = parseToolResult<{ tickets: Record<string, unknown>[] }>(
      await h.callTool('accesso_get_order', { url: TICKET_URL, include_terms: true }),
    );
    expect(withTerms.tickets[0]!['termsAndConditions']).toContain('Assumption of Risk');
    await h.close();
  });

  // Guards the hint surfacing mcp-utils 0.15 does centrally (createMcpServer,
  // mirrored by createTestHarness). The message is only "No accesso ticket link
  // available." — everything actionable is in `hint`, so if hints stopped
  // reaching the caller this is what fails. Asserting the `Hint:` prefix as
  // well as the text makes that the point of the test rather than a
  // coincidence of where the string happens to live.
  it('surfaces the hint when no link is configured', async () => {
    const h = await harness();
    const res = await h.callTool('accesso_get_order', {});
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/\n\nHint: /);
    expect(text(res)).toMatch(/ACCESSO_TICKET_URL/);
    await h.close();
  });
});

describe('accesso_get_ticket', () => {
  it('returns one admission in full', async () => {
    const h = await harness();
    const out = parseToolResult<Record<string, unknown>>(
      await h.callTool('accesso_get_ticket', { url: TICKET_URL, index: 7 }),
    );
    expect(out['packageName']).toBe('Early Drop-Off Week 12');
    expect(out['time']).toBeNull();
    await h.close();
  });

  it('names the valid range when the index is wrong', async () => {
    const h = await harness();
    const res = await h.callTool('accesso_get_ticket', { url: TICKET_URL, index: 99 });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/0–11/);
    await h.close();
  });
});

describe('accesso_save_barcodes', () => {
  it('writes files and returns their paths when the filesystem is the user\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'accesso-tool-'));
    const h = await harness({ io: new DiskFileIO(dir) });
    const out = parseToolResult<{ saved: { path: string }[] }>(
      await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0, 1] }),
    );
    expect(out.saved).toHaveLength(2);
    expect(readdirSync(dir)).toHaveLength(2);
    await h.close();
  });

  it('still names files when the order number could not be read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'accesso-tool-'));
    const anon = ORDER_HTML.replace(/ticketHeader__orderNumber/g, 'x');
    const h = await harness({ io: new DiskFileIO(dir), fetch: fakeFetch({ [HOST]: { body: anon } }) });
    await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0] });
    expect(readdirSync(dir)[0]).toBe('accesso-order-00.png');
    await h.close();
  });

  it('inlines images instead of reporting paths the caller cannot open', async () => {
    // NoFileIO models the hosted case: a written path is on a machine the user
    // has no access to, so claiming "wrote /data/x.png" would be a lie.
    const h = await harness({ io: new NoFileIO() });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0] });
    expect(res.content.some((c) => c.type === 'image')).toBe(true);
    await h.close();
  });

  it('inlines on request even when files would persist', async () => {
    const h = await harness({ io: new DiskFileIO(mkdtempSync(join(tmpdir(), 'accesso-tool-'))) });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, inline: true });
    expect(res.content.filter((c) => c.type === 'image')).toHaveLength(12);
    await h.close();
  });

  it('drops images past the byte cap and says how many, rather than flooding silently', async () => {
    const h = await harness({ io: new NoFileIO(), maxInlineBytes: 100 });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL });
    const note = JSON.parse(
      res.content.filter((c) => c.type === 'text').map((c) => c.text).join(''),
    ) as { returned: number; omittedForSize: number };
    expect(note.returned).toBeGreaterThan(0);
    expect(note.omittedForSize).toBe(12 - note.returned);
    await h.close();
  });

  it('labels each inlined image with its own ticket when an earlier one was dropped for size', async () => {
    // Regression (fleet-audit#25): a large barcode skipped by the cap, followed
    // by smaller ones that fit, left the metadata as a prefix of the selection,
    // so ticket 1's image went out labelled as ticket 0.
    const m = /data:image\/png;base64,([^"]*)"/.exec(ORDER_HTML)!;
    const big = Buffer.concat([Buffer.from(m[1]!, 'base64'), Buffer.alloc(4096)]).toString('base64');
    const html = ORDER_HTML.replace(m[1]!, big);
    const h = await harness({
      io: new NoFileIO(),
      maxInlineBytes: 1024,
      fetch: fakeFetch({ [HOST]: { body: html } }),
    });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0, 1] });
    const images = res.content.filter((c) => c.type === 'image');
    const note = JSON.parse(
      res.content.filter((c) => c.type === 'text').map((c) => c.text).join(''),
    ) as { returned: number; omittedForSize: number; omittedIndexes: number[]; tickets: { index: number }[] };
    expect(images).toHaveLength(1);
    expect(note.returned).toBe(1);
    expect(note.omittedForSize).toBe(1);
    expect(note.omittedIndexes).toEqual([0]);
    expect(note.tickets.map((t) => t.index)).toEqual([1]);
    await h.close();
  });

  it('rejects an unknown index rather than silently saving nothing', async () => {
    const h = await harness();
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [99] });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/no ticket at index 99/i);
    await h.close();
  });

  it('reports when the selected tickets carry no barcode', async () => {
    const stripped = ORDER_HTML.replace(/src="data:image\/png;base64,[^"]*"/g, 'src=""');
    const h = await harness({ fetch: fakeFetch({ [HOST]: { body: stripped } }) });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/carry a barcode/i);
    await h.close();
  });
});

const BLOB_BASE = 'https://host.example/b/reg_0123456789abcdef01234567';

/**
 * A real mcp-utils blob store whose PUTs land on a stubbed global `fetch` (the
 * ticket client has its own injected fetch, so the two never cross).
 */
function fakeStore(status = 201) {
  const puts: Array<{ url: string; type: string; bytes: Uint8Array }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      puts.push({
        url,
        type: new Headers(init!.headers).get('content-type')!,
        bytes: new Uint8Array(init!.body as ArrayBuffer),
      });
      return new Response(null, { status });
    }),
  );
  return { store: createBlobStore({ baseUrl: BLOB_BASE, signingKey: 'a2V5' }), puts };
}

const noteOf = <T,>(r: CallToolResult): T =>
  JSON.parse(r.content.filter((c) => c.type === 'text').map((c) => c.text).join('')) as T;

type Linked = { index: number; participant: string; url: string; expiresAt: string };

describe('accesso_save_barcodes on a hosted deployment', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns one signed link per barcode when inline is false, and writes nothing to disk', async () => {
    const { store, puts } = fakeStore();
    const h = await harness({ io: new NoFileIO(), store });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0, 1], inline: false });
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    const out = parseToolResult<{ saved: Linked[]; outputDir?: string; note: string }>(res);
    expect(out.outputDir).toBeUndefined();
    expect(out.saved.map((s) => s.index)).toEqual([0, 1]);
    for (const s of out.saved) {
      expect(s.url).toMatch(new RegExp(`^${BLOB_BASE}/barcodes/[0-9a-f-]{36}/accesso-[^/?]+-0[01]\\.png\\?exp=`));
      expect(Number.isNaN(Date.parse(s.expiresAt))).toBe(false);
      expect(s).not.toHaveProperty('path');
    }
    expect(out.note).toMatch(/expire/i);
    expect(puts).toHaveLength(2);
    expect(puts.every((p) => p.type === 'image/png')).toBe(true);
    await h.close();
  });

  it('still inlines small barcodes by default, as images', async () => {
    const { store, puts } = fakeStore();
    const h = await harness({ io: new NoFileIO(), store });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0] });
    expect(res.content.filter((c) => c.type === 'image')).toHaveLength(1);
    expect(puts).toHaveLength(0);
    await h.close();
  });

  it('links the barcodes past the inline cap instead of dropping them', async () => {
    const { store, puts } = fakeStore();
    const h = await harness({ io: new NoFileIO(), store, maxInlineBytes: 100 });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL });
    const note = noteOf<{
      returned: number;
      omittedForSize?: number;
      linked: Linked[];
      tickets: { index: number }[];
    }>(res);
    expect(note.returned).toBeGreaterThan(0);
    expect(note.omittedForSize).toBeUndefined();
    expect(note.returned + note.linked.length).toBe(12);
    expect(puts).toHaveLength(note.linked.length);
    const indexes = [...note.tickets, ...note.linked].map((t) => t.index).sort((a, b) => a - b);
    expect(indexes).toEqual([...Array(12).keys()]);
    await h.close();
  });

  it('never writes to the runner disk, even when one is configured, once a blob store exists', async () => {
    // A hosted runner's disk is not the caller's: inline:false must link.
    const dir = mkdtempSync(join(tmpdir(), 'accesso-tool-'));
    const { store } = fakeStore();
    const h = await harness({ io: new DiskFileIO(dir), store });
    const out = parseToolResult<{ saved: Linked[] }>(
      await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0] }),
    );
    expect(out.saved[0]!.url).toMatch(/^https:\/\/host\.example\//);
    expect(readdirSync(dir)).toHaveLength(0);
    await h.close();
  });

  it('surfaces a failed upload as a tool error rather than a half-answer', async () => {
    const { store } = fakeStore(500);
    const h = await harness({ io: new NoFileIO(), store });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0], inline: false });
    expect(res.isError).toBe(true);
    await h.close();
  });

  it('with no blob store, inline:false still returns the images and says why', async () => {
    const h = await harness({ io: new NoFileIO(), store: null });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0], inline: false });
    expect(res.content.filter((c) => c.type === 'image')).toHaveLength(1);
    expect(noteOf<{ note: string }>(res).note).toMatch(/no download link/i);
    await h.close();
  });

  it('with no blob store, refuses as too_large when not one barcode fits inline', async () => {
    const h = await harness({ io: new NoFileIO(), store: null, maxInlineBytes: 1 });
    const res = await h.callTool('accesso_save_barcodes', { url: TICKET_URL });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/too large|inline limit/i);
    await h.close();
  });

  it('reads the blob store from the environment when none is injected', async () => {
    fakeStore();
    vi.stubEnv('MCP_BLOB_BASE_URL', BLOB_BASE);
    vi.stubEnv('MCP_BLOB_SIGNING_KEY', 'a2V5');
    const h = await harness({ io: new NoFileIO() });
    const out = parseToolResult<{ saved: Linked[] }>(
      await h.callTool('accesso_save_barcodes', { url: TICKET_URL, indexes: [0], inline: false }),
    );
    expect(out.saved[0]!.url.startsWith(BLOB_BASE)).toBe(true);
    await h.close();
  });
});

describe('accesso_get_wallet_passes', () => {
  it('returns Google save links', async () => {
    const h = await harness();
    const out = parseToolResult<{ passes: { saveUrl: string }[] }>(
      await h.callTool('accesso_get_wallet_passes', { url: TICKET_URL, indexes: [0] }),
    );
    expect(out.passes[0]!.saveUrl).toBe('https://pay.google.com/gp/v/save/JWT123');
    await h.close();
  });

  it('rejects an unknown index', async () => {
    const h = await harness();
    const res = await h.callTool('accesso_get_wallet_passes', { url: TICKET_URL, indexes: [99] });
    expect(res.isError).toBe(true);
    await h.close();
  });

  it('passes the parse warning through when ids could not be mapped', async () => {
    // Dropping ONE registration input makes the positional map unsafe: the
    // parser refuses to guess, and the reason must reach the caller.
    const oneMissing = ORDER_HTML.replace(/<input[^>]*name="ticketId"[^>]*value="900012"[^>]*>/, '');
    const h = await harness({ fetch: fakeFetch({ [HOST]: { body: oneMissing } }) });
    const res = await h.callTool('accesso_get_wallet_passes', { url: TICKET_URL });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/11 ticketId input\(s\) for 12 ticket\(s\)/);
    await h.close();
  });

  it('explains when no ticket can produce a pass', async () => {
    // No ticketIds -> no wallet URLs; the warning explains why.
    const noIds = ORDER_HTML.replace(/<input[^>]*name="ticketId"[^>]*>/g, '');
    const h = await harness({ fetch: fakeFetch({ [HOST]: { body: noIds } }) });
    const res = await h.callTool('accesso_get_wallet_passes', { url: TICKET_URL });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/no wallet passes/i);
    await h.close();
  });
});

describe('accesso_resolve_link', () => {
  it('unwraps a tracking link', async () => {
    vi.stubEnv('ACCESSO_TRACKER_HOSTS', 'track.example.com');
    const h = await harness({
      trackerDispatcher: mockTracker({
        'https://track.example.com': { status: 302, headers: { location: TICKET_URL } },
      }).dispatcher,
    });
    const out = parseToolResult<{ url: string; hops: number }>(
      await h.callTool('accesso_resolve_link', { url: 'https://track.example.com/a' }),
    );
    expect(out.url).toBe(TICKET_URL);
    expect(out.hops).toBe(1);
    await h.close();
  });

  it('refuses a link through a host that is not a known tracker', async () => {
    const { dispatcher, seen } = mockTracker({
      'https://track.example.com': { status: 302, headers: { location: TICKET_URL } },
    });
    const h = await harness({ trackerDispatcher: dispatcher });
    const res = await h.callTool('accesso_resolve_link', { url: 'https://track.example.com/a' });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/track\.example\.com/);
    expect(text(res)).toMatch(/ACCESSO_TRACKER_HOSTS/);
    expect(seen).toEqual([]);
    await h.close();
  });
});

describe('accesso_healthcheck', () => {
  it('reports missing configuration without failing', async () => {
    const h = await harness();
    const out = parseToolResult<{ ok: boolean; hint: string }>(await h.callTool('accesso_healthcheck', {}));
    expect(out.ok).toBe(false);
    expect(out.hint).toMatch(/ACCESSO_TICKET_URL/);
    await h.close();
  });

  it('confirms reachability and redacts the token it used', async () => {
    const h = await harness();
    const out = parseToolResult<{ ok: boolean; reachedUrl: string; ticketCount: number }>(
      await h.callTool('accesso_healthcheck', { url: TICKET_URL }),
    );
    expect(out.ok).toBe(true);
    expect(out.ticketCount).toBe(12);
    expect(out.reachedUrl).not.toContain('A1:TOK');
    await h.close();
  });

  it('uses the configured default link', async () => {
    vi.stubEnv('ACCESSO_TICKET_URL', TICKET_URL);
    const h = await harness();
    const out = parseToolResult<{ ok: boolean; defaultTicketUrl: boolean }>(
      await h.callTool('accesso_healthcheck', {}),
    );
    expect(out.defaultTicketUrl).toBe(true);
    expect(out.ok).toBe(true);
    await h.close();
  });
});

// The order token (oToken) grants the whole order. When the link comes from
// ACCESSO_TICKET_URL the caller never held it, so no read tool may hand it back
// — not in a wallet endpoint URL, not anywhere. accesso_get_wallet_passes is
// the one deliberate exception (its save links are labelled private) and
// accesso_resolve_link returns the link the caller already supplied.
describe('order token never leaks into read results', () => {
  // Token VALUES, not parameter names: a redacted `oToken=REDACTED` is fine.
  const TOKENS = [/A1:/, /TOK/, /FIXTURETOKEN/, /google-wallet/];

  function assertNoToken(res: CallToolResult) {
    const body = text(res);
    for (const t of TOKENS) expect(body).not.toMatch(t);
  }

  it.each([
    ['accesso_get_order', {}],
    ['accesso_get_order', { view: 'full' }],
    ['accesso_get_order', { view: 'full', include_terms: true }],
    ['accesso_get_ticket', { index: 0 }],
    ['accesso_get_ticket', { index: 7, include_terms: true }],
    ['accesso_healthcheck', {}],
  ] as const)('%s %j built from ACCESSO_TICKET_URL', async (tool, args) => {
    vi.stubEnv('ACCESSO_TICKET_URL', TICKET_URL);
    const h = await harness();
    const res = await h.callTool(tool, { ...args });
    expect(res.isError).toBeFalsy();
    assertNoToken(res);
    await h.close();
  });

  it('still says whether a ticket has a wallet pass', async () => {
    const h = await harness();
    const out = parseToolResult<Record<string, unknown>>(
      await h.callTool('accesso_get_ticket', { url: TICKET_URL, index: 0 }),
    );
    expect(out['googleWalletUrl']).toBeUndefined();
    expect(out['hasWalletPass']).toBe(true);
    await h.close();
  });
});
