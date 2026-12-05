import { describe, expect, it } from 'vitest';
import type { MintHint } from '@chrischall/mcp-utils/mint';
import { expectMintHintContract, listRegisteredTools, mintHintReport } from '@chrischall/mcp-utils/test';
import { AccessoClient } from '../src/client.js';
import { NoFileIO } from '../src/io.js';
import { registerTicketTools } from '../src/tools/tickets.js';
import { HOST, ORDER_HTML, fakeFetch } from './helpers.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * asserted against the served tool list — what a host actually sees. The
 * contract rules (keys, domains, intents, alias shape, canonical only on
 * read-only what's-new/due/on reads, at most one per intent) are the
 * `@chrischall/mcp-utils/test` kit's; the tables below are this server's
 * decisions.
 *
 * This MCP reads one ticket order behind an emailed link; it has no feed that
 * answers "what's new / what's due / what's on" across a person's life, no
 * date range and no listable subjects. So every hint is a lookup or a write,
 * and nothing is canonical.
 */

/** The intent every tool declares — this table is the assertion. */
const EXPECTED_BY_INTENT = {
  lookup: ['accesso_get_order', 'accesso_get_ticket', 'accesso_get_wallet_passes', 'accesso_resolve_link'],
  other: ['accesso_save_barcodes'],
};

const served = () =>
  listRegisteredTools((server) =>
    registerTicketTools(server, {
      client: new AccessoClient({ fetch: fakeFetch({ [HOST]: { body: ORDER_HTML } }) }),
      io: new NoFileIO(),
    }),
  );

describe('_meta.mint hints', () => {
  it('every tool but the healthcheck meets the host contract, in the family group', async () => {
    expectMintHintContract(await served(), { prefix: 'accesso', domain: 'family' });
  });

  it('declares the intent table, and nothing canonical', async () => {
    const report = mintHintReport(await served(), { prefix: 'accesso', domain: 'family' });
    expect(report.byIntent).toEqual(EXPECTED_BY_INTENT);
    // Nothing here answers a what's-new/due/on question: see the file comment.
    expect(report.canonical).toEqual([]);
  });

  it('the healthcheck carries no hint', async () => {
    const health = (await served()).find((t) => t.name === 'accesso_healthcheck');
    expect(health).toBeDefined();
    expect(health?._meta?.mint).toBeUndefined();
  });

  it('declares no subject: an emailed ticket link is not a listable set of people or places', async () => {
    for (const t of await served()) expect(t._meta?.mint ?? {}, t.name).not.toHaveProperty('subject');
  });

  it('gives the ticket reads the words a person says', async () => {
    const byName = new Map((await served()).map((t) => [t.name, t._meta?.mint as MintHint | undefined]));
    expect(byName.get('accesso_get_order')?.aliases).toEqual(expect.arrayContaining(['tickets', 'admission']));
    expect(byName.get('accesso_save_barcodes')?.aliases).toEqual(expect.arrayContaining(['barcode']));
    expect(byName.get('accesso_get_wallet_passes')?.aliases).toEqual(expect.arrayContaining(['google wallet']));
  });
});
