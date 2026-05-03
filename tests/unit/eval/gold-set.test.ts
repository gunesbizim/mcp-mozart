import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  loadGoldSet,
  saveGoldSet,
  emptyGoldSet,
  appendEntry,
} from '../../../src/eval/gold-set.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

describe('gold-set', () => {
  it('returns null when no file exists', async () => {
    const tmp = mkTmp();
    try {
      const out = await loadGoldSet({ path: join(tmp, 'gold.json') });
      expect(out).toBeNull();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('round-trips empty set', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'gold.json');
      const set = emptyGoldSet();
      await saveGoldSet(set, { path });
      const loaded = await loadGoldSet({ path });
      expect(loaded?.entries).toEqual([]);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('round-trips with entries', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'gold.json');
      let set = emptyGoldSet();
      set = appendEntry(set, {
        query: 'how does X work?',
        expectedTools: [{ server: 'srv', tool: 'query' }],
        source: 'bootstrap',
      });
      await saveGoldSet(set, { path });
      const loaded = await loadGoldSet({ path });
      expect(loaded?.entries).toHaveLength(1);
      expect(loaded?.entries[0]?.query).toBe('how does X work?');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('throws on corrupt file', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'gold.json');
      writeFileSync(path, '{not json');
      await expect(loadGoldSet({ path })).rejects.toThrow();
    } finally {
      cleanTmp(tmp);
    }
  });
});
