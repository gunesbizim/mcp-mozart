import { existsSync, statSync } from 'node:fs';
import { CapabilityIndex } from '../core/capability-index.js';
import { indexPath, userHome, projectHome, modelsDir } from '../util/paths.js';

export interface RunStatusOptions {
  indexPath?: string;
  out?: (line: string) => void;
}

export interface StatusSummary {
  indexExists: boolean;
  indexPath: string;
  toolCount: number;
  serverCount: number;
  perServer: Record<string, number>;
  apiKeyPresent: boolean;
}

export async function runStatus(opts: RunStatusOptions = {}): Promise<StatusSummary> {
  const out = opts.out ?? ((line: string) => console.log(line));
  const path = opts.indexPath ?? indexPath();
  const exists = existsSync(path);

  out('mcp-mozart 0.0.1');
  out(`  user-global state:  ${userHome()}  (${existsSync(userHome()) ? 'exists' : 'missing'})`);
  out(`  per-project state:  ${projectHome()}  (${existsSync(projectHome()) ? 'exists' : 'missing'})`);
  out(`  embedding model:    Xenova/all-MiniLM-L6-v2  (${existsSync(modelsDir()) ? 'cached' : 'not downloaded'})`);
  out('');

  if (!exists) {
    out('Capability index: not yet built. Run `mozart init`.');
    return {
      indexExists: false,
      indexPath: path,
      toolCount: 0,
      serverCount: 0,
      perServer: {},
      apiKeyPresent: !!process.env.ANTHROPIC_API_KEY,
    };
  }

  const idx = new CapabilityIndex({ path });
  await idx.load();

  const perServer = new Map<string, number>();
  for (const e of idx.entries()) {
    perServer.set(e.serverKey, (perServer.get(e.serverKey) ?? 0) + 1);
  }

  const stat = statSync(path);
  out(`Capability index: ${idx.size()} tools across ${perServer.size} servers`);
  out(`  last refresh:     ${stat.mtime.toISOString()}`);
  out('');
  out('Servers:');
  for (const [server, count] of perServer) {
    out(`  ${server}  (${count} tools)`);
  }
  out('');
  const apiKeyPresent = !!process.env.ANTHROPIC_API_KEY;
  out(`API key:           ${apiKeyPresent ? 'ANTHROPIC_API_KEY set (Claude features available)' : 'ANTHROPIC_API_KEY not set (Claude features disabled)'}`);

  return {
    indexExists: true,
    indexPath: path,
    toolCount: idx.size(),
    serverCount: perServer.size,
    perServer: Object.fromEntries(perServer),
    apiKeyPresent,
  };
}
