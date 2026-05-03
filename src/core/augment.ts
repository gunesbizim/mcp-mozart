import { z } from 'zod';
import type { AnthropicClient } from './anthropic-client.js';
import type { ToolEntry } from '../types.js';
import { cacheKey } from './capability-index.js';

const DEFAULT_MIN_LENGTH = 80;

const AugmentResponseSchema = z.object({
  augmentations: z.array(
    z.object({
      toolName: z.string(),
      richDescription: z.string().min(20),
    }),
  ),
});

export interface AugmentOptions {
  client: AnthropicClient;
  minLengthThreshold?: number;
}

/**
 * For each ToolEntry whose description is too short, ask Claude to expand it
 * into something more searchable. Returns a map keyed by cacheKey.
 *
 * Errors per-batch are logged-and-skipped; the returned map contains whatever succeeded.
 */
export async function augmentThinDescriptions(
  entries: ToolEntry[],
  opts: AugmentOptions,
): Promise<Map<string, string>> {
  const minLen = opts.minLengthThreshold ?? DEFAULT_MIN_LENGTH;
  const thin = entries.filter(
    (e) => !e.augmentedDescription && (e.description ?? '').length < minLen,
  );
  if (thin.length === 0) return new Map();

  const out = new Map<string, string>();

  // Batch in groups of 10 to keep prompts manageable.
  for (let i = 0; i < thin.length; i += 10) {
    const batch = thin.slice(i, i + 10);
    const prompt = buildPrompt(batch);
    let response;
    try {
      response = await opts.client.completeJson(prompt, AugmentResponseSchema);
    } catch {
      continue;
    }
    for (const aug of response.augmentations) {
      const entry = batch.find((e) => e.toolName === aug.toolName);
      if (!entry) continue;
      out.set(cacheKey(entry.configPath, entry.serverKey, entry.toolName, entry.hash), aug.richDescription);
    }
  }

  return out;
}

function buildPrompt(batch: ToolEntry[]): string {
  const list = batch
    .map(
      (e) =>
        `- ${e.toolName} (server: ${e.serverKey}): "${e.description}"\n  inputSchema: ${JSON.stringify(e.inputSchema).slice(0, 300)}`,
    )
    .join('\n');
  return `You are helping build a semantic search index over MCP (Model Context Protocol) tools.

For each tool below, write a richer 1-3 sentence description that captures:
- what kinds of user questions this tool would answer
- what domain it operates in
- when an LLM should reach for it

Output ONLY a JSON object with this exact shape:
{ "augmentations": [ { "toolName": "...", "richDescription": "..." } ] }

Tools:
${list}`;
}
