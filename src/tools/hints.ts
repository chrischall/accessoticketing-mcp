import { mintMeta } from '@chrischall/mcp-utils/mint';

/**
 * Context-group hints, published on each tool as `_meta.mint` (the mcp-host
 * context-groups contract, typed and built by `@chrischall/mcp-utils/mint`).
 *
 * Every tool here is in the `family` group. None is `canonical`: this server
 * reads ONE order behind an emailed link (a credential, passed per call or set
 * as a default), so it has no feed that answers "what's new / due / on", no
 * date range, and no listable set of subjects to fan a question out over. The
 * hints are lookups and one write, and declare no `subject` or `when`.
 *
 * `aliases` are the words a person says (lowercase, at most 8, each at most 40
 * chars), never tool names.
 */
export const familyMeta = mintMeta('family');

/** What people call what is on an order. */
export const ORDER_ALIASES = ['tickets', 'my tickets', 'ticket order', 'admission', 'park tickets', 'entry time'];
/** What people call the scannable code. */
export const BARCODE_ALIASES = ['barcode', 'barcodes', 'scan code', 'ticket image'];
/** What people call a phone pass. */
export const WALLET_ALIASES = ['google wallet', 'wallet pass', 'add to wallet', 'phone ticket'];
