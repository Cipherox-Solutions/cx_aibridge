// OpenAI Chat Completions response shapes, built from a provider result.
import { randomUUID } from 'node:crypto';
import type { CompletionResult } from './providers/types.ts';
import type { ProviderError } from './providers/types.ts';

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
}

export const chatId = (): string => `chatcmpl-${randomUUID()}`;

export function finishReason(stopReason: string | null): 'stop' | 'length' {
  return stopReason === 'max_tokens' ? 'length' : 'stop';
}

export function chatUsage(result: CompletionResult): ChatUsage {
  const prompt = result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: result.usage.outputTokens,
    total_tokens: prompt + result.usage.outputTokens,
    prompt_tokens_details: { cached_tokens: result.usage.cacheReadTokens },
  };
}

export function chatCompletion(id: string, model: string, result: CompletionResult, created = Math.floor(Date.now() / 1000)) {
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: result.text, refusal: null }, finish_reason: finishReason(result.stopReason), logprobs: null }],
    usage: chatUsage(result),
  };
}

// A stream carries the whole answer in one content chunk: the CLIs return it at once.
export function chatChunks(id: string, model: string, result: CompletionResult, includeUsage: boolean, created = Math.floor(Date.now() / 1000)): object[] {
  const base = { id, object: 'chat.completion.chunk', created, model };
  const chunks: object[] = [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null, logprobs: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason(result.stopReason), logprobs: null }] },
  ];
  if (includeUsage) chunks.push({ ...base, choices: [], usage: chatUsage(result) });
  return chunks;
}

export function openaiErrorType(status: number): string {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 404) return 'not_found_error';
  return 'server_error';
}

export function chatError(message: string, status: number, error?: ProviderError) {
  return { error: { message, type: openaiErrorType(status), code: error?.retryable ? 'retryable' : null, param: null } };
}
