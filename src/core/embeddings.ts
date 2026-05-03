import { createHash } from 'node:crypto';
import { type Embedder, type EmbedderFactory, MozartError, MozartErrorCode } from '../types.js';

const MODEL_NAME = 'Xenova/all-MiniLM-L6-v2';
const MODEL_DIMS = 384;

let pipelinePromise: Promise<unknown> | null = null;

async function getPipeline(): Promise<(text: string | string[], opts?: object) => Promise<{ data: Float32Array }>> {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      try {
        const mod = await import('@xenova/transformers');
        return await mod.pipeline('feature-extraction', MODEL_NAME);
      } catch (err) {
        pipelinePromise = null;
        throw new MozartError(
          `failed to load embedding model ${MODEL_NAME}: ${(err as Error).message}`,
          MozartErrorCode.MODEL_DOWNLOAD_FAILED,
        );
      }
    })();
  }
  return pipelinePromise as Promise<(text: string | string[], opts?: object) => Promise<{ data: Float32Array }>>;
}

function l2Normalize(v: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += (v[i] ?? 0) * (v[i] ?? 0);
  norm = Math.sqrt(norm);
  if (norm === 0) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = (v[i] ?? 0) / norm;
  return out;
}

class RealEmbedder implements Embedder {
  readonly dimensions = MODEL_DIMS;

  async embed(text: string): Promise<Float32Array> {
    const pipe = await getPipeline();
    const out = await pipe(text, { pooling: 'mean', normalize: true });
    return l2Normalize(out.data instanceof Float32Array ? out.data : new Float32Array(out.data as ArrayLike<number>));
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    // Sequential — transformers.js batch behavior varies; sequential is safe and acceptably fast
    // for the small number of tools mozart deals with.
    const out: Float32Array[] = [];
    for (const t of texts) out.push(await this.embed(t));
    return out;
  }
}

export const realEmbedder: EmbedderFactory = async () => new RealEmbedder();

export interface StubEmbedderOptions {
  dimensions?: number;
}

class StubEmbedder implements Embedder {
  readonly dimensions: number;

  constructor(opts: StubEmbedderOptions = {}) {
    this.dimensions = opts.dimensions ?? MODEL_DIMS;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.deterministic(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.deterministic(t));
  }

  /**
   * Deterministically map text → vector using a stretched SHA256 stream.
   * Not semantically meaningful — only useful so upstream wiring can be tested.
   */
  private deterministic(text: string): Float32Array {
    const out = new Float32Array(this.dimensions);
    let counter = 0;
    let i = 0;
    while (i < this.dimensions) {
      const hash = createHash('sha256').update(`${text}|${counter}`).digest();
      for (let j = 0; j < hash.length && i < this.dimensions; j += 4) {
        // Read a 32-bit unsigned int and map to roughly [-1, 1)
        const u = hash.readUInt32BE(j);
        out[i++] = (u / 0xffffffff) * 2 - 1;
      }
      counter++;
    }
    return l2Normalize(out);
  }
}

export function stubEmbedder(opts: StubEmbedderOptions = {}): Embedder {
  return new StubEmbedder(opts);
}

export function getEmbeddingDims(): number {
  return MODEL_DIMS;
}
