import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CapabilityIndex } from '../../src/core/capability-index.js';
import { stubEmbedder } from '../../src/core/embeddings.js';
import { createMozartServer } from '../../src/server/stdio.js';
import { toolHash } from '../../src/util/hash.js';
import type { Embedder, ToolEntry } from '../../src/types.js';

async function buildIndex(
  embedder: Embedder,
  entries: Array<[string, string, string]>,
): Promise<CapabilityIndex> {
  const idx = new CapabilityIndex({ path: '/tmp/never-used.json' });
  for (const [serverKey, toolName, description] of entries) {
    const vector = await embedder.embed(`${toolName}\n${description}`);
    const e: ToolEntry = {
      configPath: '/c',
      serverKey,
      toolName,
      description,
      inputSchema: {},
      hash: toolHash(description, {}),
      vector,
    };
    idx.upsert(e);
  }
  return idx;
}

describe('mozart stdio server (in-process)', () => {
  it('exposes mozart_recommend in tools/list', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await buildIndex(e, [['srv', 'tool', 'description']]);
    const handle = await createMozartServer({ index: idx, embedder: e });

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await handle.connect(serverT);

    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await client.connect(clientT);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).toContain('mozart_recommend');

    await client.close();
    await handle.close();
  });

  it('handles a valid mozart_recommend call', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await buildIndex(e, [
      ['srv', 'search', 'Search for items in the index'],
      ['srv', 'get', 'Get an item by id'],
    ]);
    const handle = await createMozartServer({ index: idx, embedder: e });

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await handle.connect(serverT);

    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await client.connect(clientT);

    const result = await client.callTool({
      name: 'mozart_recommend',
      arguments: { query: 'search\nSearch for items in the index', threshold: 0 },
    });

    expect(result.content).toBeDefined();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.type).toBe('text');
    const parsed = JSON.parse(content[0]!.text) as {
      query: string;
      recommendations: Array<{ server: string; tool: string; score: number; reason: string }>;
      meta: { indexed_tools: number };
    };
    expect(parsed.query).toContain('search');
    expect(parsed.recommendations.length).toBeGreaterThan(0);
    expect(parsed.recommendations[0]?.tool).toBe('search');
    expect(parsed.meta.indexed_tools).toBe(2);

    await client.close();
    await handle.close();
  });

  it('returns empty recommendations for a wildly off-topic query', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await buildIndex(e, [['srv', 'tool', 'a description']]);
    const handle = await createMozartServer({ index: idx, embedder: e });

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await handle.connect(serverT);

    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await client.connect(clientT);

    const result = await client.callTool({
      name: 'mozart_recommend',
      arguments: { query: 'unrelated query', threshold: 0.99 },
    });

    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0]!.text);
    expect(parsed.recommendations).toEqual([]);

    await client.close();
    await handle.close();
  });

  it('respects topK and threshold overrides per call', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = await buildIndex(e, [
      ['srv', 'a', 'one'],
      ['srv', 'b', 'two'],
      ['srv', 'c', 'three'],
      ['srv', 'd', 'four'],
      ['srv', 'e', 'five'],
    ]);
    const handle = await createMozartServer({ index: idx, embedder: e });

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await handle.connect(serverT);

    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await client.connect(clientT);

    const result = await client.callTool({
      name: 'mozart_recommend',
      arguments: { query: 'one', topK: 2, threshold: 0 },
    });
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0]!.text);
    expect(parsed.recommendations.length).toBeLessThanOrEqual(2);

    await client.close();
    await handle.close();
  });
});
