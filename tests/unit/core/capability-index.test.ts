import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { CapabilityIndex, cacheKey } from '../../../src/core/capability-index.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { toolHash } from '../../../src/util/hash.js';
import type { DiscoveryResult, ToolEntry } from '../../../src/types.js';
import { MozartError } from '../../../src/types.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';
import { writeFileSync } from 'node:fs';

async function makeEntry(
  configPath: string,
  serverKey: string,
  toolName: string,
  description: string,
  inputSchema: Record<string, unknown> = {},
): Promise<ToolEntry> {
  const e = stubEmbedder({ dimensions: 64 });
  const vec = await e.embed(`${toolName}\n${description}`);
  return {
    configPath,
    serverKey,
    toolName,
    description,
    inputSchema,
    hash: toolHash(description, inputSchema),
    vector: vec,
  };
}

describe('cacheKey', () => {
  it('namespaces by configPath', () => {
    const k1 = cacheKey('/a/.mcp.json', 'srv', 't', 'h');
    const k2 = cacheKey('/b/.mcp.json', 'srv', 't', 'h');
    expect(k1).not.toEqual(k2);
  });

  it('changes when hash changes', () => {
    const k1 = cacheKey('/a', 's', 't', 'h1');
    const k2 = cacheKey('/a', 's', 't', 'h2');
    expect(k1).not.toEqual(k2);
  });
});

describe('CapabilityIndex basic ops', () => {
  it('starts empty', () => {
    const idx = new CapabilityIndex({ path: '/tmp/never-used.json' });
    expect(idx.size()).toBe(0);
    expect(Array.from(idx.entries())).toEqual([]);
  });

  it('upsert adds entry', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e = await makeEntry('/c', 'srv', 't', 'desc');
    idx.upsert(e);
    expect(idx.size()).toBe(1);
    const got = Array.from(idx.entries())[0];
    expect(got?.toolName).toBe('t');
  });

  it('delete removes entry', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e = await makeEntry('/c', 'srv', 't', 'desc');
    idx.upsert(e);
    const key = cacheKey(e.configPath, e.serverKey, e.toolName, e.hash);
    expect(idx.delete(key)).toBe(true);
    expect(idx.size()).toBe(0);
  });
});

describe('CapabilityIndex persistence', () => {
  it('persist + load round-trips entries with byte-exact vectors', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'index.json');
      const idx = new CapabilityIndex({ path });
      const e = await makeEntry('/c', 'srv', 't', 'description text');
      idx.upsert(e);
      await idx.persist();

      const idx2 = new CapabilityIndex({ path });
      await idx2.load();
      expect(idx2.size()).toBe(1);
      const loaded = Array.from(idx2.entries())[0]!;
      expect(loaded.toolName).toBe('t');
      expect(loaded.hash).toBe(e.hash);
      expect(Array.from(loaded.vector)).toEqual(Array.from(e.vector));
    } finally {
      cleanTmp(tmp);
    }
  });

  it('load returns silently when file missing', async () => {
    const tmp = mkTmp();
    try {
      const idx = new CapabilityIndex({ path: join(tmp, 'no-such.json') });
      await idx.load();
      expect(idx.size()).toBe(0);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('load throws INDEX_LOAD_FAILED on corrupt file', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'bad.json');
      writeFileSync(path, '{not json');
      const idx = new CapabilityIndex({ path });
      await expect(idx.load()).rejects.toThrow(MozartError);
    } finally {
      cleanTmp(tmp);
    }
  });
});

describe('CapabilityIndex.reconcile', () => {
  function makeDiscovery(serverKey: string, configPath: string, tools: Array<{ name: string; description: string }>): DiscoveryResult {
    return {
      server: { configPath, serverKey, command: 'x', args: [], env: {} },
      status: 'ok',
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: {} })),
      durationMs: 0,
    };
  }

  it('all new when index is empty', () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const r = idx.reconcile([
      makeDiscovery('srv', '/c', [
        { name: 't1', description: 'one' },
        { name: 't2', description: 'two' },
      ]),
    ]);
    expect(r.added).toHaveLength(2);
    expect(r.changed).toEqual([]);
    expect(r.removed).toEqual([]);
    expect(r.unchanged).toBe(0);
  });

  it('detects unchanged entries', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e = await makeEntry('/c', 'srv', 't1', 'unchanged');
    idx.upsert(e);

    const r = idx.reconcile([makeDiscovery('srv', '/c', [{ name: 't1', description: 'unchanged' }])]);
    expect(r.unchanged).toBe(1);
    expect(r.added).toEqual([]);
  });

  it('detects changed entries (same tool, different hash)', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e = await makeEntry('/c', 'srv', 't1', 'old description');
    idx.upsert(e);

    const r = idx.reconcile([makeDiscovery('srv', '/c', [{ name: 't1', description: 'new description' }])]);
    expect(r.changed).toHaveLength(1);
    expect(r.added).toEqual([]);
  });

  it('detects removed entries (server probed, tool gone)', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e1 = await makeEntry('/c', 'srv', 't1', 'one');
    const e2 = await makeEntry('/c', 'srv', 't2', 'two');
    idx.upsert(e1);
    idx.upsert(e2);

    const r = idx.reconcile([makeDiscovery('srv', '/c', [{ name: 't1', description: 'one' }])]);
    expect(r.removed).toHaveLength(1);
    expect(r.unchanged).toBe(1);
  });

  it('does NOT remove entries from servers that were not probed (e.g. connect failure)', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e1 = await makeEntry('/c', 'srv-A', 't1', 'one');
    const e2 = await makeEntry('/c', 'srv-B', 't2', 'two');
    idx.upsert(e1);
    idx.upsert(e2);

    // Only probe srv-A this round
    const r = idx.reconcile([makeDiscovery('srv-A', '/c', [{ name: 't1', description: 'one' }])]);
    expect(r.removed).toEqual([]);
    expect(r.unchanged).toBe(1);
  });
});

describe('CapabilityIndex.rank', () => {
  it('ranks identical vector first with score ~1', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e1 = await makeEntry('/c', 'srv', 't1', 'one');
    const e2 = await makeEntry('/c', 'srv', 't2', 'two');
    idx.upsert(e1);
    idx.upsert(e2);

    const ranked = idx.rank(e1.vector);
    expect(ranked[0]?.entry.toolName).toBe('t1');
    expect(ranked[0]?.score).toBeCloseTo(1, 5);
  });

  it('returns all entries ranked by score', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const e1 = await makeEntry('/c', 'srv', 't1', 'one');
    const e2 = await makeEntry('/c', 'srv', 't2', 'two');
    idx.upsert(e1);
    idx.upsert(e2);

    const ranked = idx.rank(e1.vector);
    expect(ranked).toHaveLength(2);
    expect(ranked[0]!.score).toBeGreaterThanOrEqual(ranked[1]!.score);
  });
});
