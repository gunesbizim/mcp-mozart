import { z } from 'zod';
import type { AnthropicClient } from '../core/anthropic-client.js';
import type { CapabilityIndex } from '../core/capability-index.js';

const BootstrapResponseSchema = z.object({
  questions: z.array(z.string().min(5)),
});

export interface BootstrapOptions {
  client: AnthropicClient;
  questionsPerTool?: number;
}

export interface CandidatePair {
  query: string;
  expectedTools: Array<{ server: string; tool: string }>;
}

/**
 * For each indexed tool, ask Claude to generate `questionsPerTool` realistic
 * user questions that should route to that tool. Returns flat list of
 * candidate (query, expectedTool) pairs. Caller is responsible for the
 * interactive confirmation flow.
 */
export async function generateBootstrapCandidates(
  index: CapabilityIndex,
  opts: BootstrapOptions,
): Promise<CandidatePair[]> {
  const n = opts.questionsPerTool ?? 3;
  const out: CandidatePair[] = [];

  for (const entry of index.entries()) {
    const prompt = buildPrompt(entry.serverKey, entry.toolName, entry.description, n);
    let response;
    try {
      response = await opts.client.completeJson(prompt, BootstrapResponseSchema);
    } catch {
      continue;
    }
    for (const q of response.questions) {
      out.push({
        query: q,
        expectedTools: [{ server: entry.serverKey, tool: entry.toolName }],
      });
    }
  }

  return out;
}

function buildPrompt(server: string, tool: string, description: string, n: number): string {
  return `You are generating gold-set evaluation queries for an MCP tool router.

For the tool below, write ${n} realistic user questions or instructions that should be answered by this tool.

Output ONLY:
{ "questions": ["question 1", "question 2", ...] }

Tool:
  server: ${server}
  name:   ${tool}
  description: ${description}`;
}
