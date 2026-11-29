// OpenAI models through the Codex CLI (`codex exec`), signed in with a ChatGPT account.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { looksSignedOut, npmGlobalBin, runCli, snippet, withTempDir } from './cli.ts';
import { ProviderError, emptyUsage, type CompletionRequest, type CompletionResult, type Effort, type Provider, type RunOptions } from './types.ts';

export function codexBin(env = process.env, platform = process.platform): string {
  return env.CODEX_BIN || npmGlobalBin('@openai/codex', 'codex', env, platform) || 'codex';
}

// D-0002: Codex is an agent with a shell, sub-agents and more. These switch off every tool that could touch
// this machine; the read-only sandbox and an empty working folder back them up. Names drift between
// Codex versions: test/live/lockdown.test.ts proves the set still holds.
export const CODEX_DISABLED_FEATURES = [
  'shell_tool',
  'code_mode_host',
  'multi_agent',
  'goals',
  'apps',
  'plugins',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'image_generation',
  'skill_search',
  'tool_suggest',
  'sleep_tool',
] as const;

const CODEX_EFFORT: Record<Effort, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' };

const tomlPath = (file: string): string => JSON.stringify(file.replaceAll('\\', '/'));

export function codexArgs(request: CompletionRequest, dir: string, systemFile: string, schemaFile: string | null): string[] {
  const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--color', 'never', '-s', 'read-only', '-C', dir];
  args.push('-c', `model_instructions_file=${tomlPath(systemFile)}`);
  args.push('-c', 'web_search="disabled"');
  for (const feature of CODEX_DISABLED_FEATURES) args.push('--disable', feature);
  if (request.model) args.push('-m', request.model);
  if (request.effort) args.push('-c', `model_reasoning_effort="${CODEX_EFFORT[request.effort]}"`);
  if (schemaFile) args.push('--output-schema', schemaFile);
  args.push('-');
  return args;
}

interface CodexEvent {
  type?: string;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; text?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; cache_write_input_tokens?: number; output_tokens?: number };
}

function failure(message: string): ProviderError {
  if (looksSignedOut(message)) return new ProviderError(message, false, 503);
  if (/invalid_json_schema|invalid schema|response_format/i.test(message)) {
    return new ProviderError(`${message} (OpenAI structured output wants every property in "required" and "additionalProperties": false)`, false, 400);
  }
  return new ProviderError(message, true);
}

// Item-level "error" events are notices (unknown config, a disabled feature); only the turn's own failure counts.
export function parseCodexOutput(stdout: string, stderr: string, exitCode: number | null, durationMs: number, wantsJson: boolean): CompletionResult {
  let text: string | null = null;
  let usage = emptyUsage();
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    const event = JSON.parse(line) as CodexEvent;
    if (event.type === 'error') throw failure(event.message ?? 'codex reported an error');
    if (event.type === 'turn.failed') throw failure(event.error?.message ?? 'codex turn failed');
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
    if (event.type === 'turn.completed' && event.usage) {
      const cached = event.usage.cached_input_tokens ?? 0;
      usage = {
        inputTokens: (event.usage.input_tokens ?? 0) - cached,
        outputTokens: event.usage.output_tokens ?? 0,
        cacheReadTokens: cached,
        cacheWriteTokens: event.usage.cache_write_input_tokens ?? 0,
      };
    }
  }
  if (exitCode !== 0 || text === null) throw failure(`codex exited ${exitCode}: ${snippet(stderr || stdout) || 'no answer'}`);
  let structured: unknown = undefined;
  if (wantsJson) {
    try {
      structured = JSON.parse(text);
    } catch {
      throw new ProviderError(`codex answered text that is not the requested JSON: ${snippet(text)}`, true);
    }
  }
  return { text, structured, stopReason: 'end_turn', costUsd: null, durationMs, usage };
}

export function openaiProvider(bin = codexBin()): Provider {
  return {
    id: 'openai',
    bin,
    // Codex runs web search through code mode, which the lockdown keeps off (D-0002).
    supports: { schema: true, effort: true, webTools: false },
    models: ['default'],
    run: (request: CompletionRequest, options: RunOptions) =>
      withTempDir(async (dir) => {
        const systemFile = path.join(dir, 'system.md');
        await writeFile(systemFile, request.system || 'You are a helpful assistant.', 'utf8');
        let schemaFile: string | null = null;
        if (request.schema) {
          schemaFile = path.join(dir, 'schema.json');
          await writeFile(schemaFile, JSON.stringify(request.schema), 'utf8');
        }
        const started = Date.now();
        const output = await runCli({ bin, args: codexArgs(request, dir, systemFile, schemaFile), stdin: request.prompt, cwd: dir, ...options });
        return parseCodexOutput(output.stdout, output.stderr, output.exitCode, Date.now() - started, Boolean(request.schema));
      }),
  };
}
