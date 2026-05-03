import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';
import type { AnthropicClient } from './anthropic-client.js';

const RoutingHintSchema = z.object({
  toolName: z.string(),
  purpose: z.string(),
  whenToUse: z.string().optional(),
  examples: z.array(z.string()).optional(),
});

const ParseResultSchema = z.object({
  hints: z.array(RoutingHintSchema),
});

export type RoutingHint = z.infer<typeof RoutingHintSchema>;

export interface ClaudeMdParserOptions {
  paths: string[];
  client: AnthropicClient;
}

export async function parseClaudeMd(opts: ClaudeMdParserOptions): Promise<RoutingHint[]> {
  const contents: string[] = [];
  for (const p of opts.paths) {
    if (!existsSync(p)) continue;
    contents.push(`# === ${p} ===\n` + readFileSync(p, 'utf-8'));
  }
  if (contents.length === 0) return [];

  const prompt = buildPrompt(contents.join('\n\n'));
  try {
    const result = await opts.client.completeJson(prompt, ParseResultSchema);
    return result.hints;
  } catch {
    return [];
  }
}

function buildPrompt(joinedContents: string): string {
  return `You are extracting MCP tool routing hints from one or more CLAUDE.md instruction files.

Look for sections that say "use tool X for question type Y" or "when X happens, prefer tool Y" or routing tables.
For each tool referenced, extract a structured routing hint.

Output ONLY a JSON object with this exact shape:
{
  "hints": [
    {
      "toolName": "tool_name_as_it_appears",
      "purpose": "what this tool is for, in one short sentence",
      "whenToUse": "optional — concrete trigger condition",
      "examples": ["optional example query 1", "..."]
    }
  ]
}

If there are no clear routing hints, return { "hints": [] }.

CLAUDE.md content:
${joinedContents}`;
}
