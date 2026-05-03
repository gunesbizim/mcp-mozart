import { z } from 'zod';
import { goldSetPath } from '../util/paths.js';
import { readJsonAtomic, writeJsonAtomic } from '../core/cache.js';

const GoldEntrySchema = z.object({
  query: z.string(),
  expectedTools: z.array(z.object({ server: z.string(), tool: z.string() })),
  addedAt: z.string(),
  source: z.enum(['bootstrap', 'manual']),
});

const GoldSetSchema = z.object({
  version: z.literal(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  entries: z.array(GoldEntrySchema),
});

export type GoldEntry = z.infer<typeof GoldEntrySchema>;
export type GoldSet = z.infer<typeof GoldSetSchema>;

export interface GoldSetIO {
  path?: string;
}

export async function loadGoldSet(opts: GoldSetIO = {}): Promise<GoldSet | null> {
  return readJsonAtomic(opts.path ?? goldSetPath(), GoldSetSchema);
}

export async function saveGoldSet(set: GoldSet, opts: GoldSetIO = {}): Promise<void> {
  await writeJsonAtomic(opts.path ?? goldSetPath(), { ...set, updatedAt: new Date().toISOString() });
}

export function emptyGoldSet(): GoldSet {
  const now = new Date().toISOString();
  return { version: 1, createdAt: now, updatedAt: now, entries: [] };
}

export function appendEntry(set: GoldSet, entry: Omit<GoldEntry, 'addedAt'>): GoldSet {
  return {
    ...set,
    entries: [...set.entries, { ...entry, addedAt: new Date().toISOString() }],
  };
}
