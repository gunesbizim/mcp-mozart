import { describe, it, expect } from 'vitest';
import { writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  parseMCPConfig,
  probeStandardConfigPaths,
  discover,
} from '../../../src/core/discovery.js';
import { MozartError } from '../../../src/types.js';
import { makeFakeMcp, transportFactoryFor } from '../../helpers/fake-mcp.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

const FIXTURES = resolve(__dirname, '../../fixtures/mcp-configs');

describe('parseMCPConfig', () => {
  it('parses a valid single-server config', () => {
    const configs = parseMCPConfig(join(FIXTURES, 'valid-single.json'));
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      serverKey: 'demo',
      command: 'echo',
      args: ['hi'],
      env: {},
    });
  });

  it('parses a valid multi-server config', () => {
    const configs = parseMCPConfig(join(FIXTURES, 'valid-multi.json'));
    expect(configs).toHaveLength(3);
    const beta = configs.find((c) => c.serverKey === 'beta');
    expect(beta?.env).toEqual({ BETA_KEY: 'value' });
  });

  it('preserves mozartExclude flag', () => {
    const configs = parseMCPConfig(join(FIXTURES, 'valid-with-mozart-exclude.json'));
    const skip = configs.find((c) => c.serverKey === 'skip-me');
    const keep = configs.find((c) => c.serverKey === 'include-me');
    expect(skip?.mozartExclude).toBe(true);
    expect(keep?.mozartExclude).toBeUndefined();
  });

  it('throws CONFIG_INVALID for malformed JSON', () => {
    expect(() => parseMCPConfig(join(FIXTURES, 'malformed-json.json'))).toThrow(MozartError);
  });

  it('throws CONFIG_INVALID for wrong shape', () => {
    expect(() => parseMCPConfig(join(FIXTURES, 'wrong-shape.json'))).toThrow(MozartError);
  });

  it('returns empty array for empty mcpServers', () => {
    const configs = parseMCPConfig(join(FIXTURES, 'empty-mcp-servers.json'));
    expect(configs).toEqual([]);
  });

  it('throws CONFIG_INVALID for missing file', () => {
    expect(() => parseMCPConfig('/nonexistent/path/to/file.json')).toThrow(MozartError);
  });

  it('absolutizes relative paths', () => {
    const configs = parseMCPConfig(join(FIXTURES, 'valid-single.json'));
    expect(configs[0]!.configPath.startsWith('/')).toBe(true);
  });
});

describe('probeStandardConfigPaths', () => {
  it('returns only existing paths', () => {
    const paths = probeStandardConfigPaths();
    for (const p of paths) {
      expect(existsSync(p)).toBe(true);
    }
  });
});

describe('discover', () => {
  it('returns empty array when no config paths exist', async () => {
    const results = await discover({ configPaths: ['/nonexistent.json'] });
    expect(results).toEqual([]);
  });

  it('connects to a fake MCP and lists its tools', async () => {
    const tmp = mkTmp();
    try {
      const fake = await makeFakeMcp([
        { name: 'search', description: 'Search the index for items.' },
        { name: 'get', description: 'Get a single item by id.' },
      ]);

      const cfgPath = join(tmp, '.mcp.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            'fake-server': { command: 'unused-because-transport-is-injected' },
          },
        }),
      );

      const results = await discover({
        configPaths: [cfgPath],
        transportFactory: transportFactoryFor({
          'fake-server': fake.clientTransport,
        }),
      });

      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe('ok');
      expect(results[0]!.tools).toHaveLength(2);
      expect(results[0]!.tools.map((t) => t.name).sort()).toEqual(['get', 'search']);
      const searchTool = results[0]!.tools.find((t) => t.name === 'search');
      expect(searchTool?.description).toBe('Search the index for items.');

      await fake.close();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('handles multiple servers in parallel', async () => {
    const tmp = mkTmp();
    try {
      const fake1 = await makeFakeMcp([{ name: 't1', description: 'd1' }]);
      const fake2 = await makeFakeMcp([{ name: 't2', description: 'd2' }]);

      const cfgPath = join(tmp, '.mcp.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            one: { command: 'x' },
            two: { command: 'y' },
          },
        }),
      );

      const results = await discover({
        configPaths: [cfgPath],
        transportFactory: transportFactoryFor({
          one: fake1.clientTransport,
          two: fake2.clientTransport,
        }),
      });

      expect(results).toHaveLength(2);
      expect(results.every((r) => r.status === 'ok')).toBe(true);

      await fake1.close();
      await fake2.close();
    } finally {
      cleanTmp(tmp);
    }
  });

  it('marks self_excluded when MOZART_SELF=1 is set', async () => {
    const tmp = mkTmp();
    try {
      const cfgPath = join(tmp, '.mcp.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            mozart: { command: 'node', env: { MOZART_SELF: '1' } },
          },
        }),
      );

      const results = await discover({ configPaths: [cfgPath] });
      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe('self_excluded');
      expect(results[0]!.tools).toEqual([]);
    } finally {
      cleanTmp(tmp);
    }
  });

  it('marks config_excluded when mozartExclude=true', async () => {
    const tmp = mkTmp();
    try {
      const cfgPath = join(tmp, '.mcp.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            skip: { command: 'node', mozartExclude: true },
          },
        }),
      );

      const results = await discover({ configPaths: [cfgPath] });
      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe('config_excluded');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('marks connect_failed on transport failure', async () => {
    const tmp = mkTmp();
    try {
      const cfgPath = join(tmp, '.mcp.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            broken: { command: 'unused' },
          },
        }),
      );

      const results = await discover({
        configPaths: [cfgPath],
        transportFactory: () => {
          throw new Error('cannot construct transport');
        },
      });

      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe('connect_failed');
      expect(results[0]!.error).toContain('cannot construct transport');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('throws on malformed config file', async () => {
    await expect(
      discover({ configPaths: [join(FIXTURES, 'malformed-json.json')] }),
    ).rejects.toThrow(MozartError);
  });
});
