import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  type DiscoveryResult,
  type MCPServerConfig,
  type MCPConfigFile,
  type ToolMetadata,
  MozartError,
  MozartErrorCode,
} from '../types.js';
import { standardConfigPaths } from '../util/paths.js';
import { type Logger, nullLogger } from '../util/log.js';

const ServerEntrySchema = z.object({
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  mozartExclude: z.boolean().optional(),
});

const MCPConfigSchema = z.object({
  mcpServers: z.record(ServerEntrySchema),
});

const PartialClaudeConfigSchema = z.object({
  mcpServers: z.record(ServerEntrySchema).optional(),
});

export interface DiscoverOptions {
  configPaths?: string[];
  selfExcludeEnv?: string;
  perServerTimeoutMs?: number;
  log?: Logger;
  /** Inject a transport factory for testing. Defaults to StdioClientTransport. */
  transportFactory?: (config: MCPServerConfig) => Transport;
}

export function probeStandardConfigPaths(): string[] {
  return standardConfigPaths().filter((p) => existsSync(p));
}

export function parseMCPConfig(path: string): MCPServerConfig[] {
  const absPath = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(absPath, 'utf-8');
  } catch (err) {
    throw new MozartError(
      `cannot read config file: ${absPath} (${(err as Error).message})`,
      MozartErrorCode.CONFIG_INVALID,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new MozartError(
      `malformed JSON in config file: ${absPath} (${(err as Error).message})`,
      MozartErrorCode.CONFIG_INVALID,
    );
  }

  // .claude.json may legitimately omit mcpServers (just contains other fields).
  // .mcp.json must have mcpServers — anything else is malformed.
  const isClaudeJson = basename(absPath) === '.claude.json';

  let parsed: MCPConfigFile | { mcpServers?: MCPConfigFile['mcpServers'] };
  const strict = MCPConfigSchema.safeParse(json);
  if (strict.success) {
    parsed = strict.data;
  } else if (isClaudeJson) {
    const partial = PartialClaudeConfigSchema.safeParse(json);
    if (!partial.success) {
      throw new MozartError(
        `wrong shape in claude config file: ${absPath}`,
        MozartErrorCode.CONFIG_INVALID,
      );
    }
    parsed = partial.data;
  } else {
    throw new MozartError(
      `wrong shape in config file: ${absPath} — missing or invalid mcpServers`,
      MozartErrorCode.CONFIG_INVALID,
    );
  }

  const servers = parsed.mcpServers ?? {};
  return Object.entries(servers).map(([serverKey, entry]) => ({
    configPath: absPath,
    serverKey,
    command: entry.command,
    args: entry.args ?? [],
    env: entry.env ?? {},
    mozartExclude: entry.mozartExclude,
  }));
}

async function probeOne(
  config: MCPServerConfig,
  opts: Required<Pick<DiscoverOptions, 'selfExcludeEnv' | 'perServerTimeoutMs'>> & {
    log: Logger;
    transportFactory?: DiscoverOptions['transportFactory'];
  },
): Promise<DiscoveryResult> {
  const start = Date.now();

  if (config.mozartExclude === true) {
    return {
      server: config,
      status: 'config_excluded',
      tools: [],
      durationMs: Date.now() - start,
    };
  }

  if (config.env[opts.selfExcludeEnv] === '1') {
    return {
      server: config,
      status: 'self_excluded',
      tools: [],
      durationMs: Date.now() - start,
    };
  }

  let transport: Transport;
  try {
    transport = opts.transportFactory
      ? opts.transportFactory(config)
      : new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: { ...process.env, ...config.env } as Record<string, string>,
        });
  } catch (err) {
    opts.log.warn(
      { serverKey: config.serverKey, err: (err as Error).message },
      'transport_construct_failed',
    );
    return {
      server: config,
      status: 'connect_failed',
      tools: [],
      error: (err as Error).message,
      durationMs: Date.now() - start,
    };
  }

  const client = new Client({ name: 'mcp-mozart-discovery', version: '0.0.1' });

  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('timeout')), opts.perServerTimeoutMs),
  );

  try {
    await Promise.race([client.connect(transport), timeoutPromise]);
  } catch (err) {
    opts.log.warn({ serverKey: config.serverKey, err: (err as Error).message }, 'connect_failed');
    return {
      server: config,
      status: 'connect_failed',
      tools: [],
      error: (err as Error).message,
      durationMs: Date.now() - start,
    };
  }

  let tools: ToolMetadata[];
  try {
    const listed = await Promise.race([client.listTools(), timeoutPromise]);
    tools = (listed.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? {},
    }));
  } catch (err) {
    await safeClose(client);
    opts.log.warn({ serverKey: config.serverKey, err: (err as Error).message }, 'list_failed');
    return {
      server: config,
      status: 'list_failed',
      tools: [],
      error: (err as Error).message,
      durationMs: Date.now() - start,
    };
  }

  await safeClose(client);

  return {
    server: config,
    status: 'ok',
    tools,
    durationMs: Date.now() - start,
  };
}

async function safeClose(client: Client): Promise<void> {
  try {
    await client.close();
  } catch {
    // ignore — best-effort cleanup
  }
}

export async function discover(opts: DiscoverOptions = {}): Promise<DiscoveryResult[]> {
  const log = opts.log ?? nullLogger();
  const selfExcludeEnv = opts.selfExcludeEnv ?? 'MOZART_SELF';
  const perServerTimeoutMs = opts.perServerTimeoutMs ?? 10_000;

  const paths = opts.configPaths ?? probeStandardConfigPaths();
  const configs: MCPServerConfig[] = [];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      configs.push(...parseMCPConfig(path));
    } catch (err) {
      if (err instanceof MozartError) {
        log.error({ path, err: err.message }, 'config_parse_failed');
        throw err;
      }
      throw err;
    }
  }

  return Promise.all(
    configs.map((c) =>
      probeOne(c, {
        selfExcludeEnv,
        perServerTimeoutMs,
        log,
        transportFactory: opts.transportFactory,
      }),
    ),
  );
}
