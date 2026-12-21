# accessoticketing-mcp — repo notes

MCP server over accesso Passport **mobile ticket links**. Read `docs/ACCESSO-API.md`
before changing anything that touches the wire.

## Shape

- `src/parse.ts` — HTML → `AccessoOrder`. All the hard-won knowledge lives here.
- `src/client.ts` — fetch, redirect resolution, the accesso-host allowlist, error mapping.
- `resolveLink` (in `src/client.ts`) is the one path that fetches non-accesso hosts. It rides
  `@chrischall/mcp-utils/netguard` `fetchPublic` (public-only pinned dispatcher, per-hop checks,
  one deadline) with `stopBefore` ending at the first accesso link; IP-literal and local names
  are refused before any request. Every hop before the accesso link must also be a known
  click-tracking or link-shortener host (`KNOWN_TRACKER_HOSTS`, plus domains from
  `ACCESSO_TRACKER_HOSTS`), checked in `stopBefore` before it is requested. Tests inject an undici
  `MockAgent` via `trackerDispatcher` and set `ACCESSO_TRACKER_HOSTS` for their `track.example.com`.
- `src/present.ts` — projections for tool output (and the reason barcodes never reach `textResult`).
- `src/io.ts` — the file-output boundary, so hosted deployments (detected via `isHostedEnv`) never write to disk or report paths nobody can open. Hosted saves go through `deliverFile` to the blob store instead: one signed link per barcode (not a zip — each is opened alone, on a phone, at the gate).
- `src/tools/tickets.ts` — the six tools (read-only, except `accesso_save_barcodes`, which writes PNGs locally or blob-store links when hosted).
- `src/tools/hints.ts` — the `_meta.mint` context-group hints (group `family`; lookups and one write, nothing canonical — see the file's comment before marking a tool canonical). `tests/hints.test.ts` holds every served tool to the contract (the `@chrischall/mcp-utils/test` kit) and pins the intent table.

## Things that will bite you

- **The ticket URL is a credential.** `oToken` grants the order. Never log it, never
  put one in a fixture, never commit one. `redactUrl` exists for this; use it on any
  path that renders a URL. The internal `googleWalletUrl` embeds it too, so
  `presentTicket` projects it to `hasWalletPass` — no read tool result may carry it.
- **An expired link returns HTTP 200** with "no tickets available to print on this
  order". Status codes tell you nothing here — gate on the body (`isExpiredOrderPage`).
- **Every ticket is rendered twice.** A mobile `#ticket-item-container<N>` grouping and
  a `.desktopTicketGrouping` one, sharing `img#barcode<N>` ids. Only the mobile blocks
  carry the container id, which is why the selector is what it is.
- **The detail panel is a sibling, not a child.** `#flip-ticket-info-container<N>` hangs
  off `#ticket-grouping-container` alongside the ticket block. Guest Number, Web Sales
  ID, Instructions and Terms all live there and must be joined back by index.
- **`ticketId` is in neither rendering** — only in the trailing "Register this ticket"
  modal forms, in ticket order. The mapping is positional and is *refused* (with a
  warning) when the counts disagree. Do not "fix" that by guessing: a shifted map hands
  out wallet links for the wrong tickets.
- **The host allowlist in `client.ts` is a security boundary.** These tools take a URL
  from the model; without it the server is an SSRF proxy. Don't widen it casually.

## Fixtures

`tests/fixtures/order.html` is a real 12-ticket order with tokens, names, order number,
guest numbers and ticketIds all replaced, and the barcodes swapped for a 1×1 PNG. If you
re-capture, sanitize the same way and re-run the leak scan before committing.

## Conventions

TDD. 100% coverage thresholds, enforced in CI — cover defensive branches rather than
adding `/* v8 ignore */`. Versioning, packaging and publishing rules: `chrischall/workflows`
`docs/fleet-conventions.md` (below).

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.
