// The contract every provider adapter implements: one stateless completion in, one result out.

export const PROVIDER_IDS = ['anthropic', 'openai', 'google'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export type JsonSchema = Record<string, unknown>;

export interface CompletionRequest {
  system: string;
  prompt: string;
  model?: string;
  effort?: Effort;
  schema?: JsonSchema;
  // Only reading the web is ever allowed; never files or a shell on this machine.
  webTools: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface CompletionResult {
  text: string;
  structured: unknown;
  stopReason: string | null;
  costUsd: number | null;
  durationMs: number | null;
  usage: Usage;
}

export interface RunOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

export interface Provider {
  id: ProviderId;
  // The CLI the adapter drives, as found on this machine.
  bin: string;
  // Model names listed by GET /v1/models; the CLI may accept others.
  models: readonly string[];
  supports: { schema: boolean; effort: boolean; webTools: boolean };
  run(request: CompletionRequest, options: RunOptions): Promise<CompletionResult>;
}

// status is the HTTP status the OpenAI-compatible endpoint answers with.
export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly status: number;
  constructor(message: string, retryable: boolean, status = 502) {
    super(message);
    this.retryable = retryable;
    this.status = status;
  }
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
