import { describe, it, expect } from 'vitest';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readJsonAtomic, writeJsonAtomic, ensureDir, fileExists } from '../../../src/core/cache.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

const Schema = z.object({ a: z.string(), b: z.number() });

describe('cache', () => {
  it('readJsonAtomic returns null when file missing', async () => {
    const tmp = mkTmp();
    try {
      const v = await readJsonAtomic(join(tmp, 'missing.json'), Schema);
      expect(v).toBeNull();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('readJsonAtomic parses valid file', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'ok.json');
      writeFileSync(path, JSON.stringify({ a: 'x', b: 1 }));
      const v = await readJsonAtomic(path, Schema);
      expect(v).toEqual({ a: 'x', b: 1 });
    } finally {
      cleanTmp(tmp);
    }
  });

  it('readJsonAtomic throws on corrupt JSON', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'bad.json');
      writeFileSync(path, '{not json');
      await expect(readJsonAtomic(path, Schema)).rejects.toThrow(/corrupt JSON/);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('readJsonAtomic throws on schema mismatch', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'wrong.json');
      writeFileSync(path, JSON.stringify({ a: 1, b: 'x' }));
      await expect(readJsonAtomic(path, Schema)).rejects.toThrow(/schema mismatch/);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('writeJsonAtomic round-trips', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'out.json');
      await writeJsonAtomic(path, { a: 'y', b: 2 });
      expect(existsSync(path)).toBe(true);
      const raw = JSON.parse(readFileSync(path, 'utf-8'));
      expect(raw).toEqual({ a: 'y', b: 2 });
    } finally {
      cleanTmp(tmp);
    }
  });

  it('writeJsonAtomic overwrites existing', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'replace.json');
      await writeJsonAtomic(path, { a: 'first', b: 1 });
      await writeJsonAtomic(path, { a: 'second', b: 2 });
      const raw = JSON.parse(readFileSync(path, 'utf-8'));
      expect(raw).toEqual({ a: 'second', b: 2 });
    } finally {
      cleanTmp(tmp);
    }
  });

  it('writeJsonAtomic creates missing parent dir', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'nested', 'sub', 'out.json');
      await writeJsonAtomic(path, { a: 'z', b: 3 });
      expect(existsSync(path)).toBe(true);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('ensureDir is a no-op when dir exists', async () => {
    const tmp = mkTmp();
    try {
      await ensureDir(tmp);
      await ensureDir(tmp);
      expect(existsSync(tmp)).toBe(true);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('fileExists detects existing and missing', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'x.txt');
      expect(await fileExists(path)).toBe(false);
      writeFileSync(path, 'x');
      expect(await fileExists(path)).toBe(true);
    } finally {
      cleanTmp(tmp);
    }
  });
});
