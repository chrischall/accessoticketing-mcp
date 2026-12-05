import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { versionSyncTest } from '@chrischall/mcp-utils/test';
import { VERSION } from '../src/version.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;

describe('version sync', () => {
  it('keeps every release-please-marked literal in sync with package.json', () => {
    expect(versionSyncTest({ srcDir: join(root, 'src'), pkgPath: join(root, 'package.json') })).toEqual([]);
  });

  it('reports the packaged version at runtime', () => {
    expect(VERSION).toBe(pkg['version']);
  });
});

// The generic packaging rules are tests/contract.test.ts (checkPackaging);
// these pin this repo's exact values.
describe('packaging', () => {
  it('publishes as @chrischall/accessoticketing-mcp', () => {
    expect(pkg['name']).toBe('@chrischall/accessoticketing-mcp');
  });

  // npm rejects a --provenance publish whose repository.url does not match the
  // sigstore bundle, and it fails AFTER release-please has tagged — so the
  // release looks green while npm never moves.
  it('declares the repository provenance requires', () => {
    expect(pkg['repository']).toEqual({
      type: 'git',
      url: 'git+https://github.com/chrischall/accessoticketing-mcp.git',
    });
  });

  it('points the plugin at the skills directory so skills are auto-discovered', () => {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin/plugin.json'), 'utf8')) as {
      skills: string;
    };
    expect(plugin.skills).toBe('./skills/');
  });
});
