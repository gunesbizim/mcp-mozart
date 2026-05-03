import { describe, it, expect } from 'vitest';
import { stubEmbedder } from '../../../src/core/embeddings.js';

describe('stubEmbedder', () => {
  it('is deterministic for the same input', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const v1 = await e.embed('hello');
    const v2 = await e.embed('hello');
    expect(Array.from(v1)).toEqual(Array.from(v2));
  });

  it('produces different vectors for different inputs', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const v1 = await e.embed('alpha');
    const v2 = await e.embed('beta');
    expect(Array.from(v1)).not.toEqual(Array.from(v2));
  });

  it('respects dimensions option', async () => {
    const e = stubEmbedder({ dimensions: 128 });
    const v = await e.embed('x');
    expect(v).toBeInstanceOf(Float32Array);
    expect(v.length).toBe(128);
    expect(e.dimensions).toBe(128);
  });

  it('produces L2-normalized vectors', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const v = await e.embed('normalize me');
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += (v[i] ?? 0) * (v[i] ?? 0);
    expect(Math.sqrt(norm)).toBeCloseTo(1, 5);
  });

  it('embedBatch matches sequential embed', async () => {
    const e = stubEmbedder({ dimensions: 64 });
    const inputs = ['a', 'b', 'c'];
    const batch = await e.embedBatch(inputs);
    const seq = await Promise.all(inputs.map((t) => e.embed(t)));
    for (let i = 0; i < inputs.length; i++) {
      expect(Array.from(batch[i]!)).toEqual(Array.from(seq[i]!));
    }
  });

  it('default dimensions is 384', async () => {
    const e = stubEmbedder();
    expect(e.dimensions).toBe(384);
    const v = await e.embed('default');
    expect(v.length).toBe(384);
  });
});
