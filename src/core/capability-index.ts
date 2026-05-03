import { z } from 'zod';
import {
  type DiscoveryResult,
  type ToolEntry,
  MozartError,
  MozartErrorCode,
} from '../types.js';
import { indexPath } from '../util/paths.js';
import { toolHash } from '../util/hash.js';
import { readJsonAtomic, writeJsonAtomic } from './cache.js';

const INDEX_VERSION = 1;

const StoredEntrySchema = z.object({
  configPath: z.string(),
  serverKey: z.string(),
  toolName: z.string(),
  description: z.string(),
  augmentedDescription: z.string().optional(),
  inputSchema: z.record(z.unknown()),
  hash: z.string(),
  vectorBase64: z.string(),
});

const StoredIndexSchema = z.object({
  version: z.literal(INDEX_VERSION),
  createdAt: z.string(),
  updatedAt: z.string(),
  embedder: z.object({
    name: z.string(),
    dimensions: z.number(),
  }),
  entries: z.array(StoredEntrySchema),
});

export function cacheKey(
  configPath: string,
  serverKey: string,
  toolName: string,
  hash: string,
): string {
  return `${configPath}::${serverKey}::${toolName}::${hash}`;
}

function vectorToBase64(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}

function base64ToVector(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  const out = new Float32Array(buf.byteLength / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

export interface CapabilityIndexOptions {
  path?: string;
  embedderName?: string;
  embedderDims?: number;
}

export interface ReconcileResult {
  added: Array<Pick<ToolEntry, 'configPath' | 'serverKey' | 'toolName' | 'description' | 'inputSchema' | 'hash'>>;
  changed: Array<Pick<ToolEntry, 'configPath' | 'serverKey' | 'toolName' | 'description' | 'inputSchema' | 'hash'>>;
  removed: string[];
  unchanged: number;
}

export class CapabilityIndex {
  private readonly path: string;
  private readonly embedderName: string;
  private readonly embedderDims: number;
  private readonly map = new Map<string, ToolEntry>();
  private createdAt = new Date().toISOString();

  constructor(opts: CapabilityIndexOptions = {}) {
    this.path = opts.path ?? indexPath();
    this.embedderName = opts.embedderName ?? 'Xenova/all-MiniLM-L6-v2';
    this.embedderDims = opts.embedderDims ?? 384;
  }

  size(): number {
    return this.map.size;
  }

  *entries(): IterableIterator<ToolEntry> {
    for (const e of this.map.values()) yield e;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): ToolEntry | undefined {
    return this.map.get(key);
  }

  upsert(entry: ToolEntry): void {
    const key = cacheKey(entry.configPath, entry.serverKey, entry.toolName, entry.hash);
    this.map.set(key, entry);
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  async load(): Promise<void> {
    let stored;
    try {
      stored = await readJsonAtomic(this.path, StoredIndexSchema);
    } catch (err) {
      throw new MozartError(
        `failed to load index at ${this.path}: ${(err as Error).message}`,
        MozartErrorCode.INDEX_LOAD_FAILED,
      );
    }
    if (!stored) return; // file missing → empty index, no error

    this.createdAt = stored.createdAt;
    this.map.clear();
    for (const e of stored.entries) {
      const entry: ToolEntry = {
        configPath: e.configPath,
        serverKey: e.serverKey,
        toolName: e.toolName,
        description: e.description,
        augmentedDescription: e.augmentedDescription,
        inputSchema: e.inputSchema,
        hash: e.hash,
        vector: base64ToVector(e.vectorBase64),
      };
      this.map.set(cacheKey(entry.configPath, entry.serverKey, entry.toolName, entry.hash), entry);
    }
  }

  async persist(): Promise<void> {
    try {
      await writeJsonAtomic(this.path, {
        version: INDEX_VERSION,
        createdAt: this.createdAt,
        updatedAt: new Date().toISOString(),
        embedder: { name: this.embedderName, dimensions: this.embedderDims },
        entries: Array.from(this.map.values()).map((e) => ({
          configPath: e.configPath,
          serverKey: e.serverKey,
          toolName: e.toolName,
          description: e.description,
          augmentedDescription: e.augmentedDescription,
          inputSchema: e.inputSchema,
          hash: e.hash,
          vectorBase64: vectorToBase64(e.vector),
        })),
      });
    } catch (err) {
      throw new MozartError(
        `failed to persist index to ${this.path}: ${(err as Error).message}`,
        MozartErrorCode.INDEX_PERSIST_FAILED,
      );
    }
  }

  /**
   * Diff discovery results vs current entries.
   * Tools in discovery but not in index → added.
   * Tools in both with different hash → changed.
   * Tools in index but not in discovery → removed.
   */
  reconcile(discoveryResults: DiscoveryResult[]): ReconcileResult {
    const seen = new Set<string>();
    const added: ReconcileResult['added'] = [];
    const changed: ReconcileResult['changed'] = [];
    let unchanged = 0;

    for (const result of discoveryResults) {
      if (result.status !== 'ok') continue;
      for (const tool of result.tools) {
        const hash = toolHash(tool.description, tool.inputSchema);
        const key = cacheKey(result.server.configPath, result.server.serverKey, tool.name, hash);
        seen.add(key);

        const partial = {
          configPath: result.server.configPath,
          serverKey: result.server.serverKey,
          toolName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          hash,
        };

        if (this.map.has(key)) {
          unchanged++;
          continue;
        }

        // Same server+tool but different hash → changed
        const existingKey = this.findKeyForTool(
          result.server.configPath,
          result.server.serverKey,
          tool.name,
        );
        if (existingKey) {
          changed.push(partial);
        } else {
          added.push(partial);
        }
      }
    }

    const removed: string[] = [];
    // Track which (config,server) pairs were observed so we don't remove tools
    // from servers that simply weren't discovered this round (e.g., transient connect failure).
    const observedServers = new Set(
      discoveryResults
        .filter((r) => r.status === 'ok')
        .map((r) => `${r.server.configPath}::${r.server.serverKey}`),
    );

    for (const [key, entry] of this.map) {
      const serverId = `${entry.configPath}::${entry.serverKey}`;
      if (!observedServers.has(serverId)) continue; // server wasn't probed; keep stale entry
      if (seen.has(key)) continue;
      removed.push(key);
    }

    return { added, changed, removed, unchanged };
  }

  private findKeyForTool(configPath: string, serverKey: string, toolName: string): string | undefined {
    const prefix = `${configPath}::${serverKey}::${toolName}::`;
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) return k;
    }
    return undefined;
  }

  /**
   * Cosine of `queryVector` (assumed L2-normalized) against every entry,
   * sorted descending.
   */
  rank(queryVector: Float32Array): Array<{ entry: ToolEntry; score: number }> {
    const out: Array<{ entry: ToolEntry; score: number }> = [];
    for (const entry of this.map.values()) {
      out.push({ entry, score: dot(queryVector, entry.vector) });
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }
}

function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
}
