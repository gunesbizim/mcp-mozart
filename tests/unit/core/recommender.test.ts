import { describe, it, expect } from 'vitest';
import { CapabilityIndex } from '../../../src/core/capability-index.js';
import { Recommender } from '../../../src/core/recommender.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { toolHash } from '../../../src/util/hash.js';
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

async function makeIndex(embedder: Embedder, entries: Array<[string, string, string]>): Promise<CapabilityIndex> {
  const idx = new CapabilityIndex({ path: '/tmp/x.json' });
  for (const [serverKey, toolName, desc] of entries) {
    idx.upsert(await makeEntry(embedder, serverKey, toolName, desc));
  }
  return idx;
}

describe('Recommender', () => {
  it('returns empty when index is empty', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const r = new Recommender({ index: idx, embedder: e });
    const out = await r.recommend({ query: 'anything' });
    expect(out.recommendations).toEqual([]);
    expect(out.meta.indexed_tools).toBe(0);
  });

  it('returns empty when query is empty string', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [['srv', 't', 'desc']]);
    const r = new Recommender({ index: idx, embedder: e });
    const out = await r.recommend({ query: '' });
    expect(out.recommendations).toEqual([]);
  });

  it('top-1 is the perfect match', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [
      ['srv', 'search', 'Search for items'],
      ['srv', 'get', 'Get an item by id'],
    ]);
    const r = new Recommender({ index: idx, embedder: e, threshold: -1 });
    // The query reproduces the embedding text for "search" exactly.
    const out = await r.recommend({ query: 'search\nSearch for items' });
    expect(out.recommendations[0]?.tool).toBe('search');
    expect(out.recommendations[0]?.score).toBeCloseTo(1, 4);
  });

  it('respects topK override', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [
      ['srv', 't1', 'one'],
      ['srv', 't2', 'two'],
      ['srv', 't3', 'three'],
      ['srv', 't4', 'four'],
      ['srv', 't5', 'five'],
    ]);
    const r = new Recommender({ index: idx, embedder: e, threshold: -1, topK: 3 });
    const def = await r.recommend({ query: 'one' });
    expect(def.recommendations).toHaveLength(3);
    const five = await r.recommend({ query: 'one', topK: 5 });
    expect(five.recommendations).toHaveLength(5);
    const one = await r.recommend({ query: 'one', topK: 1 });
    expect(one.recommendations).toHaveLength(1);
  });

  it('respects threshold override', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [['srv', 't', 'desc']]);
    const r = new Recommender({ index: idx, embedder: e, threshold: 0 });
    const wide = await r.recommend({ query: 'unrelated' });
    expect(wide.recommendations.length).toBeGreaterThanOrEqual(0);
    const strict = await r.recommend({ query: 'unrelated', threshold: 0.99 });
    expect(strict.recommendations).toEqual([]);
    expect(strict.meta.above_threshold).toBe(0);
  });

  it('attaches reason from description', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [['srv', 'tool', 'A nice descriptive sentence about the tool.']]);
    const r = new Recommender({ index: idx, embedder: e, threshold: -1 });
    const out = await r.recommend({ query: 'tool' });
    expect(out.recommendations[0]?.reason).toContain('descriptive sentence');
  });

  it('truncates long reasons at word boundary with ellipsis', async () => {
    const long = 'word '.repeat(100).trim();
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [['srv', 'tool', long]]);
    const r = new Recommender({ index: idx, embedder: e, threshold: -1 });
    const out = await r.recommend({ query: 'tool' });
    expect(out.recommendations[0]?.reason.length).toBeLessThanOrEqual(201);
    expect(out.recommendations[0]?.reason.endsWith('…')).toBe(true);
  });

  it('uses augmentedDescription when present', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [['srv', 'tool', 'short']]);
    const entry = Array.from(idx.entries())[0]!;
    entry.augmentedDescription = 'AUG: a richer description used for the reason.';
    const r = new Recommender({ index: idx, embedder: e, threshold: -1 });
    const out = await r.recommend({ query: 'tool' });
    expect(out.recommendations[0]?.reason).toContain('AUG');
  });

  it('meta block fields are populated and consistent', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [
      ['srv', 'a', 'one'],
      ['srv', 'b', 'two'],
    ]);
    const r = new Recommender({ index: idx, embedder: e, threshold: 0 });
    const out = await r.recommend({ query: 'one' });
    expect(out.meta.indexed_tools).toBe(2);
    expect(out.meta.considered).toBe(2);
    expect(out.meta.above_threshold).toBeGreaterThanOrEqual(0);
    expect(out.meta.threshold).toBe(0);
    expect(out.meta.embedding_ms).toBeGreaterThanOrEqual(0);
    expect(out.meta.scoring_ms).toBeGreaterThanOrEqual(0);
  });

  it('is deterministic with stub embedder', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [
      ['srv', 'a', 'one'],
      ['srv', 'b', 'two'],
    ]);
    const r = new Recommender({ index: idx, embedder: e, threshold: -1 });
    const r1 = await r.recommend({ query: 'one' });
    const r2 = await r.recommend({ query: 'one' });
    expect(r1.recommendations.map((x) => x.tool)).toEqual(r2.recommendations.map((x) => x.tool));
  });

  it('all below threshold returns empty list', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await makeIndex(e, [['srv', 't', 'desc']]);
    const r = new Recommender({ index: idx, embedder: e, threshold: 1.1 });
    const out = await r.recommend({ query: 'desc' });
    expect(out.recommendations).toEqual([]);
  });

  it('reasonFor static helper handles empty description', () => {
    const e: ToolEntry = {
      configPath: '/c',
      serverKey: 's',
      toolName: 't',
      description: '',
      inputSchema: {},
      hash: 'h',
      vector: new Float32Array(2),
    };
    expect(Recommender.reasonFor(e, 0.9)).toBe('s.t');
  });
});
