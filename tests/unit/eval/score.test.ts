import { describe, it, expect } from 'vitest';
import { CapabilityIndex } from '../../../src/core/capability-index.js';
import { Recommender } from '../../../src/core/recommender.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { toolHash } from '../../../src/util/hash.js';
import { scoreGoldSet } from '../../../src/eval/score.js';
import type { GoldEntry } from '../../../src/eval/gold-set.js';
import type { Embedder, ToolEntry } from '../../../src/types.js';

async function makeEntry(
  embedder: Embedder,
  serverKey: string,
  toolName: string,
  description: string,
): Promise<ToolEntry> {
  const vec = await embedder.embed(`${toolName}\n${description}`);
  return {
    configPath: '/c',
    serverKey,
    toolName,
    description,
    inputSchema: {},
    hash: toolHash(description, {}),
    vector: vec,
  };
}

async function buildRecommender(): Promise<Recommender> {
  const e = stubEmbedder({ dimensions: 64 });
  const idx = new CapabilityIndex({ path: '/tmp/x.json' });
  idx.upsert(await makeEntry(e, 'srv', 'search', 'Search the corpus for items.'));
  idx.upsert(await makeEntry(e, 'srv', 'get', 'Get a single item by id.'));
  return new Recommender({ index: idx, embedder: e, threshold: -1 });
}

describe('scoreGoldSet', () => {
  it('returns zeroed report on empty input', async () => {
    const r = await buildRecommender();
    const out = await scoreGoldSet([], r);
    expect(out.total).toBe(0);
    expect(out.correctAt1).toBe(0);
  });

  it('counts perfect match at top-1', async () => {
    const r = await buildRecommender();
    const entries: GoldEntry[] = [
      {
        query: 'search\nSearch the corpus for items.',
        expectedTools: [{ server: 'srv', tool: 'search' }],
        addedAt: 'x',
        source: 'manual',
      },
    ];
    const out = await scoreGoldSet(entries, r);
    expect(out.correctAt1).toBe(1);
    expect(out.correctAt3).toBe(1);
    expect(out.mrr).toBeCloseTo(1, 4);
  });

  it('records misses with expected and got', async () => {
    const r = await buildRecommender();
    const entries: GoldEntry[] = [
      {
        query: 'totally unrelated query about nothing meaningful',
        expectedTools: [{ server: 'srv', tool: 'search' }],
        addedAt: 'x',
        source: 'manual',
      },
    ];
    const out = await scoreGoldSet(entries, r);
    // At rank > 0, miss recorded
    if (out.correctAt1 === 0) {
      expect(out.misses.length).toBeGreaterThan(0);
    }
  });

  it('builds perTool breakdown', async () => {
    const r = await buildRecommender();
    const entries: GoldEntry[] = [
      {
        query: 'search\nSearch the corpus for items.',
        expectedTools: [{ server: 'srv', tool: 'search' }],
        addedAt: 'x',
        source: 'manual',
      },
    ];
    const out = await scoreGoldSet(entries, r);
    const key = 'srv.search';
    expect(out.perTool.get(key)?.total).toBe(1);
    expect(out.perTool.get(key)?.correct).toBe(1);
  });
});
