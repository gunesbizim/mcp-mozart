import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startWatcher } from '../../../src/core/watcher.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('startWatcher', () => {
  it('fires once after a single file change (debounced)', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, '.mcp.json');
      writeFileSync(path, '{"mcpServers":{}}');

      let calls = 0;
      const handle = startWatcher({
        paths: [path],
        onChange: async () => {
          calls++;
        },
        debounceMs: 50,
      });

      await wait(150);
      writeFileSync(path, '{"mcpServers":{"a":{"command":"x"}}}');
      await wait(300);
      await handle.flush();

      expect(calls).toBeGreaterThanOrEqual(1);
      await handle.close();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('coalesces multiple rapid writes into a single fire', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, '.mcp.json');
      writeFileSync(path, '{"mcpServers":{}}');

      let calls = 0;
      const handle = startWatcher({
        paths: [path],
        onChange: async () => {
          calls++;
        },
        debounceMs: 100,
      });

      await wait(150);
      for (let i = 0; i < 5; i++) {
        writeFileSync(path, JSON.stringify({ mcpServers: { x: { command: String(i) } } }));
        await wait(20);
      }
      await wait(300);
      await handle.flush();

      // Should be 1 (or possibly 2 if a fire happens between writes), but never 5.
      expect(calls).toBeLessThanOrEqual(2);
      expect(calls).toBeGreaterThanOrEqual(1);
      await handle.close();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('errors in onChange do not crash the watcher', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, '.mcp.json');
      writeFileSync(path, '{"mcpServers":{}}');

      let calls = 0;
      const handle = startWatcher({
        paths: [path],
        onChange: async () => {
          calls++;
          if (calls === 1) throw new Error('boom');
        },
        debounceMs: 50,
      });

      await wait(150);
      writeFileSync(path, '{"mcpServers":{"a":{"command":"x"}}}');
      await wait(200);
      writeFileSync(path, '{"mcpServers":{"b":{"command":"y"}}}');
      await wait(200);
      await handle.flush();

      expect(calls).toBeGreaterThanOrEqual(2);
      await handle.close();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('close stops further fires', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, '.mcp.json');
      writeFileSync(path, '{"mcpServers":{}}');

      let calls = 0;
      const handle = startWatcher({
        paths: [path],
        onChange: async () => {
          calls++;
        },
        debounceMs: 50,
      });

      await wait(150);
      writeFileSync(path, '{"mcpServers":{"a":{"command":"x"}}}');
      await wait(150);
      await handle.flush();
      const initial = calls;
      await handle.close();

      writeFileSync(path, '{"mcpServers":{"b":{"command":"y"}}}');
      await wait(300);
      expect(calls).toBe(initial);
    } finally {
      cleanTmp(tmp);
    }
  });
});
