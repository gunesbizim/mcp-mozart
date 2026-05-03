import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { parseJsonResponse } from '../../../src/core/anthropic-client.js';

const Schema = z.object({ a: z.string() });

describe('parseJsonResponse', () => {
  it('parses raw JSON', () => {
    const out = parseJsonResponse('{"a":"hello"}', Schema);
    expect(out.a).toBe('hello');
  });

  it('parses JSON inside fenced code block', () => {
    const text = 'Sure, here:\n```json\n{"a":"x"}\n```\nthat\'s it.';
    expect(parseJsonResponse(text, Schema).a).toBe('x');
  });

  it('parses JSON inside generic fenced block', () => {
    const text = '```\n{"a":"y"}\n```';
    expect(parseJsonResponse(text, Schema).a).toBe('y');
  });

  it('extracts JSON blob from prose', () => {
    const text = 'I think the answer is {"a":"z"} as you can see.';
    expect(parseJsonResponse(text, Schema).a).toBe('z');
  });

  it('handles nested braces', () => {
    const Nested = z.object({ a: z.object({ b: z.string() }) });
    const text = '```\n{"a":{"b":"deep"}}\n```';
    expect(parseJsonResponse(text, Nested).a.b).toBe('deep');
  });

  it('throws when response is not parseable JSON', () => {
    expect(() => parseJsonResponse('not json at all', Schema)).toThrow();
  });

  it('throws when JSON does not match schema', () => {
    expect(() => parseJsonResponse('{"b":"wrong field"}', Schema)).toThrow(/schema/);
  });
});
