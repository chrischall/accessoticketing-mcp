import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

/**
 * Boots the REAL built artifacts — the bin entry, and dist/bundle.js from a
 * directory with no node_modules, as the .mcpb runs it — and runs an
 * `initialize` + `tools/list` handshake. Only a built artifact can show a `bin`
 * pointing at a path tsc did not emit, or an eager import the bundle did not
 * inline (node-html-parser must be).
 *
 * ACCESSO_TICKET_URL is blanked on purpose: the server must still boot and
 * answer the host's install-time probe (the deferred-config-error contract).
 */
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 6, // a floor, never the exact count
  mustInclude: ['accesso_healthcheck', 'accesso_get_order'],
  blankEnv: ['ACCESSO_TICKET_URL'],
});
