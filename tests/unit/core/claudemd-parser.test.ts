import { describe, it, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parseClaudeMd } from '../../../src/core/claudemd-parser.js';
import type { AnthropicClient } from '../../../src/core/anthropic-client.js';
import { mkTmp, cleanTmp } from '../../helpers/tmp-dir.js';

function fakeClient(returns: unknown): AnthropicClient {
  return {
    async completeJson(_prompt, schema) {
      return (schema as z.ZodType).parse(returns);
    },
  };
}

describe('parseClaudeMd', () => {
  it('returns empty when no paths exist', async () => {
    const out = await parseClaudeMd({
      paths: ['/no/such/file.md'],
      client: fakeClient({ hints: [] }),
    });
    expect(out).toEqual([]);
  });

  it('returns hints from the client', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'CLAUDE.md');
      writeFileSync(path, '# Routing\nUse search for X.\nUse get for Y.');
      const hints = [
        { toolName: 'search', purpose: 'finds things' },
        { toolName: 'get', purpose: 'fetches one' },
      ];
      const out = await parseClaudeMd({
        paths: [path],
        client: fakeClient({ hints }),
      });
      expect(out).toHaveLength(2);
      expect(out[0]?.toolName).toBe('search');
    } finally {
      cleanTmp(tmp);
    }
  });

  it('returns empty when client throws', async () => {
    const tmp = mkTmp();
    try {
      const path = join(tmp, 'CLAUDE.md');
      writeFileSync(path, 'some content');
      const client: AnthropicClient = {
        completeJson: vi.fn().mockRejectedValue(new Error('api down')),
      };
      const out = await parseClaudeMd({ paths: [path], client });
      expect(out).toEqual([]);
    } finally {
      cleanTmp(tmp);
    }
  });
});
