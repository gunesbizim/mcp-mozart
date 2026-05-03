import type { CapabilityIndex } from './capability-index.js';
import type {
  Embedder,
  RecommendInput,
  RecommendResponse,
  Recommendation,
  ToolEntry,
} from '../types.js';

const DEFAULT_TOP_K = 3;
const DEFAULT_THRESHOLD = 0.5;
const REASON_MAX_LENGTH = 200;

export interface RecommenderOptions {
  index: CapabilityIndex;
  embedder: Embedder;
  topK?: number;
  threshold?: number;
}

export class Recommender {
  private readonly index: CapabilityIndex;
  private readonly embedder: Embedder;
  private readonly defaultTopK: number;
  private readonly defaultThreshold: number;

  constructor(opts: RecommenderOptions) {
    this.index = opts.index;
    this.embedder = opts.embedder;
    this.defaultTopK = opts.topK ?? readEnvNumber('MOZART_TOP_K', DEFAULT_TOP_K);
    this.defaultThreshold = opts.threshold ?? readEnvFloat('MOZART_THRESHOLD', DEFAULT_THRESHOLD);
  }

  async recommend(input: RecommendInput): Promise<RecommendResponse> {
    const topK = clampInt(input.topK ?? this.defaultTopK, 1, 100);
    const threshold = clampFloat(input.threshold ?? this.defaultThreshold, -1, 1);
    const indexed = this.index.size();

    if (!input.query || indexed === 0) {
      return {
        query: input.query ?? '',
        recommendations: [],
        meta: {
          indexed_tools: indexed,
          considered: indexed,
          above_threshold: 0,
          threshold,
          embedding_ms: 0,
          scoring_ms: 0,
        },
      };
    }

    const eStart = Date.now();
    const queryVec = await this.embedder.embed(input.query);
    const eMs = Date.now() - eStart;

    const sStart = Date.now();
    const ranked = this.index.rank(queryVec);
    const aboveThreshold = ranked.filter((r) => r.score >= threshold);
    const top = aboveThreshold.slice(0, topK);
    const sMs = Date.now() - sStart;

    const recommendations: Recommendation[] = top.map((r) => ({
      server: r.entry.serverKey,
      tool: r.entry.toolName,
      score: r.score,
      reason: Recommender.reasonFor(r.entry, r.score),
    }));

    return {
      query: input.query,
      recommendations,
      meta: {
        indexed_tools: indexed,
        considered: indexed,
        above_threshold: aboveThreshold.length,
        threshold,
        embedding_ms: eMs,
        scoring_ms: sMs,
      },
    };
  }

  static reasonFor(entry: ToolEntry, _score: number): string {
    const text = (entry.augmentedDescription ?? entry.description ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return `${entry.serverKey}.${entry.toolName}`;
    if (text.length <= REASON_MAX_LENGTH) return text;
    // Truncate at last whitespace boundary before the limit, then add ellipsis.
    const cut = text.slice(0, REASON_MAX_LENGTH);
    const ws = cut.lastIndexOf(' ');
    return (ws > 40 ? cut.slice(0, ws) : cut) + '…';
  }
}

function readEnvNumber(key: string, fallback: number): number {
  const v = process.env[key];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function readEnvFloat(key: string, fallback: number): number {
  const v = process.env[key];
  if (!v) return fallback;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

function clampFloat(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
