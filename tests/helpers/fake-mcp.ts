import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';

export interface FakeTool {
  name: string;
  description: string;
  inputShape?: Record<string, z.ZodTypeAny>;
}

export interface FakeMcpHandle {
  serverTransport: Transport;
  clientTransport: Transport;
  server: McpServer;
  close(): Promise<void>;
}

/**
 * Spin up an in-process MCP server with the given tools and return a paired
 * client transport ready to be passed to a Client.
 */
export async function makeFakeMcp(tools: FakeTool[]): Promise<FakeMcpHandle> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: 'fake-mcp', version: '0.0.1' });

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputShape ?? {},
      },
      async () => ({
        content: [{ type: 'text' as const, text: `fake response from ${tool.name}` }],
      }),
    );
  }

  await server.connect(serverTransport);

  return {
    serverTransport,
    clientTransport,
    server,
    async close() {
      await server.close();
    },
  };
}

/**
 * Build a transportFactory that returns a pre-paired transport for a given serverKey.
 * Pass this to discover({ transportFactory }) to test against in-process fake MCPs.
 */
export function transportFactoryFor(
  bindings: Record<string, Transport>,
): (config: { serverKey: string }) => Transport {
  return (config) => {
    const t = bindings[config.serverKey];
    if (!t) throw new Error(`no fake MCP bound for serverKey: ${config.serverKey}`);
    return t;
  };
}
