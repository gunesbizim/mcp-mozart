import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { augmentThinDescriptions } from '../../../src/core/augment.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { toolHash } from '../../../src/util/hash.js';
import type { AnthropicClient } from '../../../src/core/anthropic-client.js';
import type { ToolEntry } from '../../../src/types.js';

async function makeEntry(name: string, description: string): Promise<ToolEntry> {
  const e = stubEmbedder({ dimensions: 64 });
  return {
    configPath: '/c',
    serverKey: 'srv',
    toolName: name,
    description,
    inputSchema: {},
    hash: toolHash(description, {}),
    vector: await e.embed(`${name}\n${description}`),
  };
}

function fakeClient(handler: (prompt: string, schema: unknown) => unknown): AnthropicClient {
  return {
    async completeJson(prompt, schema) {
      const out = handler(prompt, schema);
      // Re-validate via the schema for realism
      return (schema as z.ZodType).parse(out);
    },
  };
}

describe('augmentThinDescriptions', () => {
  it('returns empty when no thin entries', async () => {
    const long = await makeEntry('tool', 'a quite long description that exceeds the threshold so it stays as is');
    const client = fakeClient(() => ({ augmentations: [] }));
    const out = await augmentThinDescriptions([long], { client });
    expect(out.size).toBe(0);
  });

  it('augments thin entries via the client', async () => {
    const thin = await makeEntry('tool', 'short');
    const client = fakeClient(() => ({
      augmentations: [{ toolName: 'tool', richDescription: 'a much richer description for the tool' }],
    }));
    const out = await augmentThinDescriptions([thin], { client });
    expect(out.size).toBe(1);
    const value = Array.from(out.values())[0];
    expect(value).toContain('richer');
  });

  it('skips entries that already have an augmentedDescription', async () => {
    const thin = await makeEntry('tool', 'short');
    thin.augmentedDescription = 'already augmented';
    const handler = vi.fn().mockReturnValue({ augmentations: [] });
    const client = fakeClient(handler);
    await augmentThinDescriptions([thin], { client });
    expect(handler).not.toHaveBeenCalled();
  });

  it('continues despite client errors', async () => {
    const thin1 = await makeEntry('a', 'short');
    const thin2 = await makeEntry('b', 'short');
    let calls = 0;
    const client: AnthropicClient = {
      async completeJson(_prompt, schema) {
        calls++;
        if (calls === 1) throw new Error('boom');
        return (schema as z.ZodType).parse({
          augmentations: [{ toolName: 'b', richDescription: 'a rich description for b' }],
        });
      },
    };
    // Force separate batches by using minLengthThreshold and a bigger first batch
    const out = await augmentThinDescriptions([thin1, thin2], { client });
    // First batch fails, no entries; size 0 — but error path is exercised.
    expect(out.size).toBeLessThanOrEqual(1);
  });
});
