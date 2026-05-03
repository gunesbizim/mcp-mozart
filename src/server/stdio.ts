import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { CapabilityIndex } from '../core/capability-index.js';
import { Recommender } from '../core/recommender.js';
import { realEmbedder, getEmbeddingDims } from '../core/embeddings.js';
import type { Embedder, EmbedderFactory } from '../types.js';
import { createLogger } from '../util/log.js';

const SERVER_NAME = 'mcp-mozart';
const SERVER_VERSION = '0.0.1';

const RecommendInputShape = {
  query: z.string().describe('The user query to route'),
  topK: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe('Number of recommendations to return (default 3)'),
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Minimum cosine similarity to consider (default 0.5)'),
};

export interface MozartServerOptions {
  index?: CapabilityIndex;
  embedderFactory?: EmbedderFactory;
  embedder?: Embedder;
}

export interface MozartServerHandle {
  server: McpServer;
  recommender: Recommender;
  index: CapabilityIndex;
  embedder: Embedder;
  /** For tests: connect to the given transport instead of stdio. */
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

export async function createMozartServer(opts: MozartServerOptions = {}): Promise<MozartServerHandle> {
  const log = createLogger({ module: 'server' });

  const index = opts.index ?? new CapabilityIndex({ embedderDims: getEmbeddingDims() });
  if (!opts.index) {
    try {
      await index.load();
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'index_load_failed');
    }
  }

  const embedder = opts.embedder ?? (await (opts.embedderFactory ?? realEmbedder)());

  const recommender = new Recommender({ index, embedder });

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    'mozart_recommend',
    {
      description:
        'Given a query, return a ranked list of MCP tools most likely to answer it. Does not call those tools — only recommends.',
      inputSchema: RecommendInputShape,
    },
    async (input) => {
      const result = await recommender.recommend({
        query: input.query,
        topK: input.topK,
        threshold: input.threshold,
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  return {
    server,
    recommender,
    index,
    embedder,
    async connect(transport: Transport) {
      await server.connect(transport);
    },
    async close() {
      await server.close();
    },
  };
}

/**
 * Bootstrap entry — used by `mozart serve` and by direct invocation in .mcp.json.
 */
export async function startStdioServer(opts: MozartServerOptions = {}): Promise<MozartServerHandle> {
  const handle = await createMozartServer(opts);
  await handle.connect(new StdioServerTransport());
  process.on('SIGINT', () => void handle.close());
  process.on('SIGTERM', () => void handle.close());
  return handle;
}
