import { createInterface } from 'node:readline/promises';
import { CapabilityIndex } from '../core/capability-index.js';
import { Recommender } from '../core/recommender.js';
import { realEmbedder, stubEmbedder, getEmbeddingDims } from '../core/embeddings.js';
import { loadGoldSet, saveGoldSet, emptyGoldSet, appendEntry, type GoldSet } from '../eval/gold-set.js';
import { generateBootstrapCandidates } from '../eval/bootstrap.js';
import { scoreGoldSet, type ScoreReport } from '../eval/score.js';
import { realAnthropicClient, type AnthropicClient } from '../core/anthropic-client.js';
import type { Embedder, EmbedderFactory } from '../types.js';

export interface RunEvalOptions {
  indexPath?: string;
  goldPath?: string;
  embedderFactory?: EmbedderFactory;
  stub?: boolean;
  out?: (line: string) => void;
  /** When true, run interactive bootstrap. */
  bootstrap?: boolean;
  /** Inject Anthropic client (for tests). */
  anthropicClient?: AnthropicClient;
  /** Inject prompt function (for tests). Defaults to readline against stdin/stdout. */
  prompt?: (question: string) => Promise<string>;
}

export async function runEval(opts: RunEvalOptions = {}): Promise<ScoreReport | null> {
  const out = opts.out ?? ((line: string) => console.log(line));

  if (opts.bootstrap) {
    await runBootstrap(opts);
    return null;
  }

  const gold = await loadGoldSet({ path: opts.goldPath });
  if (!gold || gold.entries.length === 0) {
    out('No gold set found. Run `mozart eval --bootstrap` first.');
    return null;
  }

  const embedder: Embedder = opts.embedderFactory
    ? await opts.embedderFactory()
    : opts.stub
      ? stubEmbedder({ dimensions: getEmbeddingDims() })
      : await realEmbedder();

  const index = new CapabilityIndex({ path: opts.indexPath, embedderDims: embedder.dimensions });
  await index.load();
  const recommender = new Recommender({ index, embedder, threshold: -1 });

  const report = await scoreGoldSet(gold.entries, recommender);

  out(`Loaded gold set: ${report.total} entries.`);
  out('');
  out(`  correct@1:  ${report.correctAt1}/${report.total}  (${pct(report.correctAt1, report.total)}%)`);
  out(`  correct@3:  ${report.correctAt3}/${report.total}  (${pct(report.correctAt3, report.total)}%)`);
  out(`  MRR:        ${report.mrr.toFixed(3)}`);
  out('');
  if (report.misses.length) {
    out(`Misses (${report.misses.length}):`);
    for (const m of report.misses.slice(0, 10)) {
      out(`  Q: ${m.query.slice(0, 80)}`);
      out(`     expected: ${m.expected.map((e) => `${e.server}.${e.tool}`).join(', ')}`);
      out(`     got:      ${m.got.map((g) => `${g.server}.${g.tool}@${g.score.toFixed(2)}`).join(', ')}`);
    }
  }

  return report;
}

function pct(a: number, b: number): string {
  if (b === 0) return '0.0';
  return ((100 * a) / b).toFixed(1);
}

async function runBootstrap(opts: RunEvalOptions): Promise<void> {
  const out = opts.out ?? ((line: string) => console.log(line));

  let client = opts.anthropicClient;
  if (!client) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      out('Bootstrap requires ANTHROPIC_API_KEY (or an injected client).');
      return;
    }
    client = await realAnthropicClient({ apiKey });
  }

  const embedder: Embedder = opts.embedderFactory
    ? await opts.embedderFactory()
    : opts.stub
      ? stubEmbedder({ dimensions: getEmbeddingDims() })
      : await realEmbedder();
  const index = new CapabilityIndex({ path: opts.indexPath, embedderDims: embedder.dimensions });
  await index.load();

  if (index.size() === 0) {
    out('Capability index is empty. Run `mozart init` first.');
    return;
  }

  out(`Generating candidate questions for ${index.size()} indexed tools…`);
  const candidates = await generateBootstrapCandidates(index, { client });
  out(`Got ${candidates.length} candidate questions. Walking through interactively.\n`);

  const ask = opts.prompt ?? defaultPrompt();
  let set: GoldSet = (await loadGoldSet({ path: opts.goldPath })) ?? emptyGoldSet();
  let accepted = 0;

  for (const c of candidates) {
    out(`Q: ${c.query}`);
    out(`   suggested: ${c.expectedTools.map((t) => `${t.server}.${t.tool}`).join(', ')}`);
    const answer = (await ask('   accept? [y/n/skip] ')).trim().toLowerCase();
    if (answer === 'y' || answer === 'yes') {
      set = appendEntry(set, { query: c.query, expectedTools: c.expectedTools, source: 'bootstrap' });
      accepted++;
    }
  }

  await saveGoldSet(set, { path: opts.goldPath });
  out(`Saved gold set with ${accepted} new entries (total: ${set.entries.length}).`);
}

function defaultPrompt(): (question: string) => Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return async (q) => {
    const ans = await rl.question(q);
    return ans;
  };
}

