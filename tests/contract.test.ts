import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  annotationProblems,
  checkManifestRoster,
  checkPackaging,
  checkReleaseFiles,
  listRegisteredTools,
} from '@chrischall/mcp-utils/test';
import { AccessoClient } from '../src/client.js';
import { NoFileIO } from '../src/io.js';
import { registerTicketTools } from '../src/tools/tickets.js';
import { HOST, ORDER_HTML, fakeFetch } from './helpers.js';

const root = join(import.meta.dirname, '..');

const served = () =>
  listRegisteredTools((server) =>
    registerTicketTools(server, {
      client: new AccessoClient({ fetch: fakeFetch({ [HOST]: { body: ORDER_HTML } }) }),
      io: new NoFileIO(),
    }),
  );

describe('fleet contract', () => {
  it('annotates every tool per the fleet rules', async () => {
    expect(annotationProblems(await served())).toEqual([]);
  });

  it('lists exactly the served tools in manifest.json', async () => {
    expect(checkManifestRoster({ root, registered: await served() })).toEqual([]);
  });

  // npm provenance, scoped public access, files (dist, skills, mint.yaml), one
  // bin, plugin.json mcpServers, .mcp.json launching the published package,
  // server.json description <= 100 chars and current schemas.
  it('passes the packaging checks', () => {
    expect(checkPackaging({ root })).toEqual([]);
  });

  // Every version-bearing manifest equals package.json and is registered in
  // release-please extra-files; one missing drifts silently until a release.
  it('keeps the release files in sync', () => {
    expect(checkReleaseFiles({ root })).toEqual([]);
  });
});
