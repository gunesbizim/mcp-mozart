import { describe, it, expect } from 'vitest';
import { realEmbedder, getEmbeddingDims } from '../../src/core/embeddings.js';

// One slow integration test that actually loads transformers.js and the MiniLM-L6-v2 model.
// On first run it downloads ~25MB to ~/.cache/huggingface; subsequent runs are warm.
// CI caches that path. Locally, expect 5-15s on first run, <1s after.
describe('real embedder integration', () => {
  it(
    'loads, produces 384-dim L2-normalized vectors, and ranks related text higher than unrelated',
    { timeout: 60_000 },
    async () => {
      const e = await realEmbedder();
      expect(e.dimensions).toBe(getEmbeddingDims());

      const v = await e.embed('search the corpus for related items');
      expect(v).toBeInstanceOf(Float32Array);
      expect(v.length).toBe(384);

      let norm = 0;
      for (let i = 0; i < v.length; i++) norm += (v[i] ?? 0) * (v[i] ?? 0);
      expect(Math.sqrt(norm)).toBeCloseTo(1, 3);

      // Semantic sanity: same/related text scores higher than unrelated.
      const v2 = await e.embed('look up items in the search index');
      const v3 = await e.embed('how to fry an egg in butter');
      const dot = (a: Float32Array, b: Float32Array) => {
        let s = 0;
        for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
        return s;
      };
      expect(dot(v, v2)).toBeGreaterThan(dot(v, v3));
    },
  );
});
