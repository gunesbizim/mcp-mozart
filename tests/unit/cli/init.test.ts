import { describe, it, expect } from 'vitest';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runInit } from '../../../src/cli/init.js';
import { runStatus } from '../../../src/cli/status.js';
import { runRescan } from '../../../src/cli/rescan.js';
import { stubEmbedder } from '../../../src/core/embeddings.js';
import { CapabilityIndex } from '../../../src/core/capability-index.js';
import { makeFakeMcp, transportFactoryFor } from '../../helpers/fake-mcp.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

describe('runInit', () => {
  it('discovers, embeds, and persists', async () => {
    const tmp = mkTmp();
    try {
      const fake = await makeFakeMcp([
        { name: 'search', description: 'Search the corpus.' },
        { name: 'get', description: 'Fetch one item.' },
      ]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');

      const lines: string[] = [];
      const summary = await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake.clientTransport }),
        indexPath,
        out: (l) => lines.push(l),
      });

      expect(summary.servers).toBe(1);
      expect(summary.serversOk).toBe(1);
      expect(summary.tools).toBe(2);
      expect(summary.embedded).toBe(2);
      expect(existsSync(indexPath)).toBe(true);

      const idx = new CapabilityIndex({ path: indexPath, embedderDims: 64 });
      await idx.load();
      expect(idx.size()).toBe(2);

      await fake.close();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('handles empty discovery without error', async () => {
    const tmp = mkTmp();
    try {
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: {} }));
      const summary = await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        indexPath: join(tmp, 'index.json'),
        out: () => {},
      });
      expect(summary.servers).toBe(0);
      expect(summary.tools).toBe(0);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('rescan re-embeds only changed tools', async () => {
    const tmp = mkTmp();
    try {
      const fake1 = await makeFakeMcp([{ name: 'search', description: 'Original.' }]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');

      await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake1.clientTransport }),
        indexPath,
        out: () => {},
      });
      await fake1.close();

      // New fake with same tool name but updated description
      const fake2 = await makeFakeMcp([{ name: 'search', description: 'Updated description.' }]);
      const summary = await runRescan({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake2.clientTransport }),
        indexPath,
        out: () => {},
      });
      // Initial run added 1; rescan re-embeds 1 (changed)
      expect(summary.embedded).toBe(1);
      await fake2.close();
    } finally {
      cleanTmp(tmp);
    }
  });
});

describe('runStatus', () => {
  it('reports missing index', async () => {
    const tmp = mkTmp();
    try {
      const lines: string[] = [];
      const s = await runStatus({
        indexPath: join(tmp, 'index.json'),
        out: (l) => lines.push(l),
      });
      expect(s.indexExists).toBe(false);
      expect(s.toolCount).toBe(0);
      expect(lines.join('\n')).toContain('not yet built');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('reports populated index', async () => {
    const tmp = mkTmp();
    try {
      const fake = await makeFakeMcp([{ name: 't', description: 'd' }]);
      const cfg = join(tmp, '.mcp.json');
      writeFileSync(cfg, JSON.stringify({ mcpServers: { fake: { command: 'unused' } } }));
      const indexPath = join(tmp, 'index.json');

      await runInit({
        configPath: cfg,
        embedderFactory: async () => stubEmbedder({ dimensions: 64 }),
        transportFactory: transportFactoryFor({ fake: fake.clientTransport }),
        indexPath,
        out: () => {},
      });

      const s = await runStatus({ indexPath, out: () => {} });
      expect(s.indexExists).toBe(true);
      expect(s.toolCount).toBe(1);
      expect(s.perServer.fake).toBe(1);

      await fake.close();
    } finally {
      cleanTmp(tmp);
    }
  });
});
