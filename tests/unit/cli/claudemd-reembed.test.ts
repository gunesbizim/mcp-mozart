import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { runInit } from '../../../src/cli/init.js';
import { CapabilityIndex } from '../../../src/core/capability-index.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { makeFakeMcp, transportFactoryFor } from '../../helpers/fake-mcp.js';
import type { AnthropicClient } from '../../../src/core/anthropic-client.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

function fakeClient(seq: unknown[]): AnthropicClient {
  let i = 0;
  return {
    async completeJson(_prompt, schema) {
      const out = seq[i++];
      return (schema as z.ZodType).parse(out);
    },
  };
}

describe('init --augment + CLAUDE.md mining', () => {
  it('re-embeds entries affected by mined routing hints', async () => {
    const tmp = mkTmp();
    try {
      // Tool with a long-ish description so augmentation is skipped (we want CLAUDE.md path)
      const fake = await makeFakeMcp([
        {
          name: 'searchSymbol',
          description:
            'A long-ish description well above the 80 char threshold so augmentation is skipped completely on this entry.',
        },
      ]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');

      const claudeMdPath = join(tmp, 'CLAUDE.md');
      writeFileSync(claudeMdPath, '# routing\nUse searchSymbol when looking for a function definition.\n');

      // Description above 80 chars → augmentThinDescriptions filters it out and never hits the
      // client. Only parseClaudeMd consumes a response.
      const client = fakeClient([
        {
          hints: [
            {
              toolName: 'searchSymbol',
              purpose: 'finds function definitions in code',
              whenToUse: 'when looking for where something is declared',
            },
          ],
        },
      ]);

      // First pass with no hints: capture pre-mining vector (run init without --augment)
      await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake.clientTransport }),
        indexPath,
        out: () => {},
      });
      const idxBefore = new CapabilityIndex({ path: indexPath, embedderDims: 64 });
      await idxBefore.load();
      const beforeEntry = Array.from(idxBefore.entries())[0]!;
      const beforeVec = Array.from(beforeEntry.vector);

      // Recreate fake (the previous one is closed) for the augment pass
      const fake2 = await makeFakeMcp([
        {
          name: 'searchSymbol',
          description:
            'A long-ish description well above the 80 char threshold so augmentation is skipped completely on this entry.',
        },
      ]);

      // Second pass with --augment + CLAUDE.md mining
      const summary = await runInit({
        configPath: cfg,
        augment: true,
        anthropicClient: client,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake2.clientTransport }),
        indexPath,
        claudeMdPaths: [claudeMdPath],
        out: () => {},
      });
      expect(summary.routingHints).toBe(1);

      // Vector should have changed because augmentedDescription was set + re-embedded
      const idxAfter = new CapabilityIndex({ path: indexPath, embedderDims: 64 });
      await idxAfter.load();
      const afterEntry = Array.from(idxAfter.entries())[0]!;
      expect(afterEntry.augmentedDescription).toBeDefined();
      expect(afterEntry.augmentedDescription).toContain('finds function definitions');
      const afterVec = Array.from(afterEntry.vector);
      expect(afterVec).not.toEqual(beforeVec);

      await fake.close();
      await fake2.close();
    } finally {
      cleanTmp(tmp);
    }
  });
});
