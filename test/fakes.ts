// Providers that answer without a CLI, for tests of everything around the adapters.
import { emptyUsage, ProviderError, type CompletionRequest, type CompletionResult, type Provider, type ProviderId } from '../src/providers/types.ts';

export interface FakeProvider extends Provider {
  calls: CompletionRequest[];
}

export function fakeProvider(id: ProviderId, answer: (request: CompletionRequest) => CompletionResult | ProviderError = echo, supports = { schema: true, effort: true, webTools: true }): FakeProvider {
  const calls: CompletionRequest[] = [];
  return {
    id,
    bin: `fake-${id}`,
    models: ['default'],
    supports,
    calls,
    run: async (request) => {
      calls.push(request);
      const result = answer(request);
      if (result instanceof ProviderError) throw result;
      return result;
    },
  };
}

export function echo(request: CompletionRequest): CompletionResult {
  return { text: `echo: ${request.prompt}`, structured: undefined, stopReason: 'end_turn', costUsd: null, durationMs: 1, usage: { ...emptyUsage(), inputTokens: 3, outputTokens: 2 } };
}
