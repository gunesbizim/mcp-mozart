import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { CapabilityIndex } from '../../../src/core/capability-index.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { toolHash } from '../../../src/util/hash.js';
import { generateBootstrapCandidates } from '../../../src/eval/bootstrap.js';
import type { AnthropicClient } from '../../../src/core/anthropic-client.js';

function fakeClient(returns: unknown): AnthropicClient {
  return {
    async completeJson(_prompt, schema) {
      return (schema as z.ZodType).parse(returns);
    },
  };
}

describe('generateBootstrapCandidates', () => {
  it('returns no candidates for empty index', async () => {
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const out = await generateBootstrapCandidates(idx, { client: fakeClient({ questions: [] }) });
    expect(out).toEqual([]);
  });

  it('returns one candidate per generated question', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const vec = await e.embed('tool\nA tool.');
    idx.upsert({
      configPath: '/c',
      serverKey: 'srv',
      toolName: 'tool',
      description: 'A tool.',
      inputSchema: {},
      hash: toolHash('A tool.', {}),
      vector: vec,
    });

    const client = fakeClient({
      questions: ['what does it do?', 'how do I use it?', 'when is it called?'],
    });
    const out = await generateBootstrapCandidates(idx, { client });
    expect(out).toHaveLength(3);
    expect(out[0]?.expectedTools[0]?.tool).toBe('tool');
  });

  it('skips a tool when client throws', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const idx = new CapabilityIndex({ path: '/tmp/x.json' });
    const vec = await e.embed('tool\nA tool.');
    idx.upsert({
      configPath: '/c',
      serverKey: 'srv',
      toolName: 'tool',
      description: 'A tool.',
      inputSchema: {},
      hash: toolHash('A tool.', {}),
      vector: vec,
    });

    const client: AnthropicClient = {
      async completeJson() {
        throw new Error('boom');
      },
    };
    const out = await generateBootstrapCandidates(idx, { client });
    expect(out).toEqual([]);
  });
});
