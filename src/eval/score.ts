import type { GoldEntry } from './gold-set.js';
import type { Recommender } from '../core/recommender.js';

export interface ScoreReport {
  total: number;
  correctAt1: number;
  correctAt3: number;
  mrr: number;
  perTool: Map<string, { correct: number; total: number }>;
  misses: Array<{
    query: string;
    expected: Array<{ server: string; tool: string }>;
    got: Array<{ server: string; tool: string; score: number }>;
  }>;
}

function isMatch(
  expected: Array<{ server: string; tool: string }>,
  candidate: { server: string; tool: string },
): boolean {
  return expected.some((e) => e.server === candidate.server && e.tool === candidate.tool);
}

export async function scoreGoldSet(
  entries: GoldEntry[],
  recommender: Recommender,
): Promise<ScoreReport> {
  const report: ScoreReport = {
    total: entries.length,
    correctAt1: 0,
    correctAt3: 0,
    mrr: 0,
    perTool: new Map(),
    misses: [],
  };
  if (entries.length === 0) return report;

  let mrrSum = 0;
  for (const entry of entries) {
    const result = await recommender.recommend({ query: entry.query, topK: 10, threshold: -1 });
    const top = result.recommendations;
    let rank = -1;
    for (let i = 0; i < top.length; i++) {
      if (isMatch(entry.expectedTools, top[i]!)) {
        rank = i;
        break;
      }
    }

    if (rank === 0) report.correctAt1++;
    if (rank >= 0 && rank < 3) report.correctAt3++;
    mrrSum += rank >= 0 ? 1 / (rank + 1) : 0;

    for (const exp of entry.expectedTools) {
      const key = `${exp.server}.${exp.tool}`;
      const cur = report.perTool.get(key) ?? { correct: 0, total: 0 };
      cur.total++;
      if (rank === 0) cur.correct++;
      report.perTool.set(key, cur);
    }

    if (rank !== 0) {
      report.misses.push({
        query: entry.query,
        expected: entry.expectedTools,
        got: top.slice(0, 3),
      });
    }
  }

  report.mrr = mrrSum / entries.length;
  return report;
}
