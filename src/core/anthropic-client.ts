import type { ZodType } from 'zod';

export interface AnthropicClient {
  completeJson<T>(prompt: string, schema: ZodType<T>): Promise<T>;
}

export interface RealAnthropicOptions {
  apiKey: string;
  model?: string;
  maxTokens?: number;
}

/**
 * Lazy-loads @anthropic-ai/sdk so the dependency cost is only paid when this code path runs.
 */
export async function realAnthropicClient(opts: RealAnthropicOptions): Promise<AnthropicClient> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: opts.apiKey });
  const model = opts.model ?? process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-6';
  const maxTokens = opts.maxTokens ?? 4096;

  return {
    async completeJson<T>(prompt: string, schema: ZodType<T>): Promise<T> {
      const response = await client.messages.create({
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      });
      const text = response.content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('');
      return parseJsonResponse(text, schema);
    },
  };
}

export function parseJsonResponse<T>(text: string, schema: ZodType<T>): T {
  // Try fenced code block first
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1]! : extractJsonBlob(text) ?? text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.trim());
  } catch (err) {
    throw new Error(`failed to parse JSON from LLM response: ${(err as Error).message}`);
  }
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(`LLM response did not match schema: ${validated.error.message}`);
  }
  return validated.data;
}

function extractJsonBlob(text: string): string | null {
  // Find the first { or [ and the matching closing brace by counting depth
  let start = -1;
  let opener = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' || text[i] === '[') {
      start = i;
      opener = text[i]!;
      break;
    }
  }
  if (start === -1) return null;
  const closer = opener === '{' ? '}' : ']';
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === opener) depth++;
    else if (text[i] === closer) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
