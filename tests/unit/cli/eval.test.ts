import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { runEval } from '../../../src/cli/eval.js';
import { runInit } from '../../../src/cli/init.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { loadGoldSet } from '../../../src/eval/gold-set.js';
import { makeFakeMcp, transportFactoryFor } from '../../helpers/fake-mcp.js';
import type { AnthropicClient } from '../../../src/core/anthropic-client.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

function fakeClient(returns: unknown): AnthropicClient {
  return {
    async completeJson(_prompt, schema) {
      return (schema as z.ZodType).parse(returns);
    },
  };
}

describe('runEval --bootstrap', () => {
  it('walks through candidates and persists accepted entries', async () => {
    const tmp = mkTmp();
    try {
      // 1) Build an index against a fake MCP
      const fake = await makeFakeMcp([{ name: 'search', description: 'Search corpus.' }]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');
      await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake.clientTransport }),
        indexPath,
        out: () => {},
      });
      await fake.close();

      // 2) Run bootstrap with stub answers
      const goldPath = join(tmp, 'gold.json');
      const lines: string[] = [];
      const answers = ['y']; // accept the one candidate
      let idx = 0;
      await runEval({
        bootstrap: true,
        indexPath,
        goldPath,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        anthropicClient: fakeClient({ questions: ['how do I search?'] }),
        prompt: async () => answers[idx++] ?? 'n',
        out: (l) => lines.push(l),
      });

      const gold = await loadGoldSet({ path: goldPath });
      expect(gold?.entries).toHaveLength(1);
      expect(gold?.entries[0]?.query).toBe('how do I search?');
      expect(gold?.entries[0]?.expectedTools[0]?.tool).toBe('search');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('reports when gold set missing', async () => {
    const tmp = mkTmp();
    try {
      const lines: string[] = [];
      const result = await runEval({
        indexPath: join(tmp, 'index.json'),
        goldPath: join(tmp, 'gold.json'),
        out: (l) => lines.push(l),
      });
      expect(result).toBeNull();
      expect(lines.join('\n')).toContain('No gold set');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('replays gold set and reports correct@1', async () => {
    const tmp = mkTmp();
    try {
      // Build index
      const fake = await makeFakeMcp([
        { name: 'search', description: 'Search the corpus.' },
        { name: 'get', description: 'Get one item.' },
      ]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');
      await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake.clientTransport }),
        indexPath,
        out: () => {},
      });
      await fake.close();

      // Hand-write a gold set whose query exactly matches the embedding text
      const goldPath = join(tmp, 'gold.json');
      writeFileSync(
        goldPath,
        JSON.stringify({
          version: 1,
          createdAt: 'x',
          updatedAt: 'x',
          entries: [
            {
              query: 'search\nSearch the corpus.',
              expectedTools: [{ server: 'fake', tool: 'search' }],
              addedAt: 'x',
              source: 'manual',
            },
          ],
        }),
      );

      const lines: string[] = [];
      const report = await runEval({
        indexPath,
        goldPath,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        out: (l) => lines.push(l),
      });
      expect(report?.total).toBe(1);
      expect(report?.correctAt1).toBe(1);
    } finally {
      cleanTmp(tmp);
    }
  });
});

describe('runInit --augment', () => {
  it('augments thin descriptions when client provided', async () => {
    const tmp = mkTmp();
    try {
      const fake = await makeFakeMcp([{ name: 'tool', description: 'short' }]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');

      const summary = await runInit({
        configPath: cfg,
        augment: true,
        anthropicClient: fakeClient({
          augmentations: [{ toolName: 'tool', richDescription: 'a much richer description for the tool' }],
        }),
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake.clientTransport }),
        indexPath,
        claudeMdPaths: [],
        out: () => {},
      });

      expect(summary.augmented).toBe(1);
      await fake.close();
    } finally {
      cleanTmp(tmp);
    }
  });
});
