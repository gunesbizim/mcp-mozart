import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { discover } from '../core/discovery.js';
import { CapabilityIndex } from '../core/capability-index.js';
import { realEmbedder, getEmbeddingDims, stubEmbedder } from '../core/embeddings.js';
import { augmentThinDescriptions } from '../core/augment.js';
import { parseClaudeMd, type RoutingHint } from '../core/claudemd-parser.js';
import { realAnthropicClient, type AnthropicClient } from '../core/anthropic-client.js';
import { toolHash } from '../util/hash.js';
import type { Embedder, EmbedderFactory, ToolEntry } from '../types.js';
import { createLogger } from '../util/log.js';

export interface RunInitOptions {
  configPath?: string;
  verbose?: boolean;
  /** Run optional Claude-powered augmentation + CLAUDE.md mining. Requires ANTHROPIC_API_KEY. */
  augment?: boolean;
  /** When true, use stub embedder (for tests). */
  stub?: boolean;
  /** Inject embedder factory (overrides stub). */
  embedderFactory?: EmbedderFactory;
  /** Inject discover transport factory (for tests). */
  transportFactory?: Parameters<typeof discover>[0] extends { transportFactory?: infer T } ? T : never;
  /** Override index path. */
  indexPath?: string;
  /** Pretty CLI output (vs structured logs). */
  pretty?: boolean;
  /** Output sink for human-facing summary. Defaults to console.log. */
  out?: (line: string) => void;
  /** Inject Anthropic client (for tests). */
  anthropicClient?: AnthropicClient;
  /** Override CLAUDE.md paths to mine. Defaults to standard locations. */
  claudeMdPaths?: string[];
}

export interface InitSummary {
  servers: number;
  serversOk: number;
  tools: number;
  embedded: number;
  augmented: number;
  routingHints: number;
  durationMs: number;
}

function defaultClaudeMdPaths(): string[] {
  return [
    './CLAUDE.md',
    './.claude/CLAUDE.md',
    join(homedir(), '.claude', 'CLAUDE.md'),
  ];
}

export async function runInit(opts: RunInitOptions = {}): Promise<InitSummary> {
  const start = Date.now();
  const out = opts.out ?? ((line: string) => console.log(line));
  const log = createLogger({
    module: 'init',
    level: opts.verbose ? 'debug' : 'info',
    pretty: opts.pretty,
  });

  const configPaths = opts.configPath ? [opts.configPath] : undefined;

  out('Discovering MCP servers…');
  const results = await discover({
    configPaths,
    log,
    transportFactory: opts.transportFactory,
  });

  const ok = results.filter((r) => r.status === 'ok');
  const totalTools = ok.reduce((acc, r) => acc + r.tools.length, 0);

  for (const r of results) {
    const tag = r.status === 'ok' ? '✓' : '!';
    out(`  ${tag} ${r.server.serverKey}  (${r.status}, ${r.tools.length} tools, ${r.durationMs}ms)`);
  }

  if (totalTools === 0) {
    out('No tools to embed. Index unchanged.');
    return {
      servers: results.length,
      serversOk: ok.length,
      tools: 0,
      embedded: 0,
      augmented: 0,
      routingHints: 0,
      durationMs: Date.now() - start,
    };
  }

  let embedder: Embedder;
  if (opts.embedderFactory) {
    embedder = await opts.embedderFactory();
  } else if (opts.stub) {
    embedder = stubEmbedder({ dimensions: getEmbeddingDims() });
  } else {
    embedder = await realEmbedder();
  }

  const index = new CapabilityIndex({
    path: opts.indexPath,
    embedderDims: embedder.dimensions,
  });
  try {
    await index.load();
  } catch {
    // corrupt or missing — start fresh
    index.clear();
  }

  const reconciled = index.reconcile(results);
  const toEmbed = [...reconciled.added, ...reconciled.changed];

  out(
    `Reconcile: +${reconciled.added.length} added, ~${reconciled.changed.length} changed, -${reconciled.removed.length} removed, ${reconciled.unchanged} unchanged.`,
  );

  // Remove gone tools
  for (const key of reconciled.removed) index.delete(key);

  // Embed and upsert
  const texts = toEmbed.map((t) => `${t.toolName}\n${t.description}`);
  const vectors = texts.length ? await embedder.embedBatch(texts) : [];
  for (let i = 0; i < toEmbed.length; i++) {
    const partial = toEmbed[i]!;
    const entry: ToolEntry = {
      configPath: partial.configPath,
      serverKey: partial.serverKey,
      toolName: partial.toolName,
      description: partial.description,
      inputSchema: partial.inputSchema,
      hash: toolHash(partial.description, partial.inputSchema),
      vector: vectors[i]!,
    };
    index.upsert(entry);
  }

  // Optional augmentation + CLAUDE.md mining (requires ANTHROPIC_API_KEY or injected client)
  let augmented = 0;
  let routingHints = 0;
  if (opts.augment) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    let client: AnthropicClient | null = opts.anthropicClient ?? null;
    if (!client && apiKey) {
      try {
        client = await realAnthropicClient({ apiKey });
      } catch (err) {
        out(`Augmentation skipped — failed to init Anthropic client: ${(err as Error).message}`);
      }
    }
    if (!client) {
      out('Augmentation skipped — set ANTHROPIC_API_KEY to enable.');
    } else {
      const allEntries = Array.from(index.entries());
      const augMap = await augmentThinDescriptions(allEntries, { client });
      augmented = augMap.size;
      if (augmented > 0) {
        out(`Augmented ${augmented} thin descriptions. Re-embedding…`);
        const reEmbedTexts: string[] = [];
        const reEmbedKeys: string[] = [];
        for (const [key, aug] of augMap) {
          const e = index.get(key);
          if (!e) continue;
          e.augmentedDescription = aug;
          reEmbedTexts.push(`${e.toolName}\n${aug}`);
          reEmbedKeys.push(key);
        }
        const reVecs = await embedder.embedBatch(reEmbedTexts);
        for (let i = 0; i < reEmbedKeys.length; i++) {
          const e = index.get(reEmbedKeys[i]!);
          if (e) e.vector = reVecs[i]!;
        }
      }

      const claudeMdPaths = opts.claudeMdPaths ?? defaultClaudeMdPaths();
      const presentPaths = claudeMdPaths.filter((p) => existsSync(p));
      if (presentPaths.length) {
        const hints: RoutingHint[] = await parseClaudeMd({ paths: presentPaths, client });
        routingHints = hints.length;
        if (routingHints > 0) {
          out(`Mined ${routingHints} routing hints from CLAUDE.md.`);
          // Fold hints into augmentedDescription on matching tools, then re-embed those entries.
          // Multiple servers may expose the same tool name; we apply to all matches.
          const affectedKeys = new Set<string>();
          for (const hint of hints) {
            for (const e of index.entries()) {
              if (e.toolName !== hint.toolName) continue;
              const merged = [e.augmentedDescription ?? e.description, hint.purpose, hint.whenToUse]
                .filter(Boolean)
                .join(' ');
              e.augmentedDescription = merged;
              affectedKeys.add(
                `${e.configPath}::${e.serverKey}::${e.toolName}::${e.hash}`,
              );
            }
          }
          if (affectedKeys.size) {
            const keys = [...affectedKeys];
            const texts = keys.map((k) => {
              const e = index.get(k)!;
              return `${e.toolName}\n${e.augmentedDescription ?? e.description}`;
            });
            const vectors = await embedder.embedBatch(texts);
            for (let i = 0; i < keys.length; i++) {
              const e = index.get(keys[i]!);
              if (e) e.vector = vectors[i]!;
            }
          }
        }
      }
    }
  }

  await index.persist();
  const dur = Date.now() - start;
  out(`Embedded ${toEmbed.length} tools. Total indexed: ${index.size()}. ${dur}ms.`);
  return {
    servers: results.length,
    serversOk: ok.length,
    tools: totalTools,
    embedded: toEmbed.length,
    augmented,
    routingHints,
    durationMs: dur,
  };
}
