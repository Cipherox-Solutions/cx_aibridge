// Claude through the Claude Code CLI (`claude -p`), signed in with a Claude account.
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { looksSignedOut, runCli, snippet, withTempDir } from './cli.ts';
import { ProviderError, type CompletionRequest, type CompletionResult, type Provider, type RunOptions } from './types.ts';

export function claudeBin(env = process.env, platform = process.platform, exists = existsSync): string {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const npmExe = platform === 'win32' && env.APPDATA ? path.join(env.APPDATA, 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe') : null;
  return npmExe && exists(npmExe) ? npmExe : 'claude';
}

const WEB_TOOLS = 'WebSearch,WebFetch';

// No session, no MCP servers, none of the operator's settings, and no tools unless the call asks for the web ones.
export function claudeArgs(request: CompletionRequest, systemFile: string): string[] {
  const tools = request.webTools ? WEB_TOOLS : '';
  const args = ['-p', '--output-format', 'json', '--system-prompt-file', systemFile, '--tools', tools, '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config', '--setting-sources', ''];
  if (tools) args.push('--allowedTools', tools);
  if (request.model) args.push('--model', request.model);
  if (request.effort) args.push('--effort', request.effort);
  if (request.schema) args.push('--json-schema', JSON.stringify(request.schema));
  return args;
}

interface ClaudeJson {
  result?: unknown;
  is_error?: boolean;
  structured_output?: unknown;
  stop_reason?: string | null;
  total_cost_usd?: number | null;
  duration_ms?: number | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export function parseClaudeOutput(stdout: string, stderr: string, exitCode: number | null): CompletionResult {
  let parsed: ClaudeJson;
  try {
    parsed = JSON.parse(stdout) as ClaudeJson;
  } catch {
    throw new ProviderError(`claude exited ${exitCode}: ${snippet(stderr || stdout)}`, true);
  }
  if (!parsed || typeof parsed.result !== 'string') throw new ProviderError(`claude exited ${exitCode}: unexpected output`, true);
  if (parsed.is_error) {
    const message = parsed.result || 'claude reported an error';
    const signedOut = looksSignedOut(message);
    throw new ProviderError(message, !signedOut, signedOut ? 503 : 502);
  }
  const usage = parsed.usage ?? {};
  return {
    text: parsed.result,
    structured: parsed.structured_output,
    stopReason: parsed.stop_reason ?? null,
    costUsd: parsed.total_cost_usd ?? null,
    durationMs: parsed.duration_ms ?? null,
    usage: {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    },
  };
}

export function anthropicProvider(bin = claudeBin()): Provider {
  return {
    id: 'anthropic',
    bin,
    supports: { schema: true, effort: true, webTools: true },
    models: ['opus', 'sonnet', 'haiku'],
    run: (request: CompletionRequest, options: RunOptions) =>
      // The system prompt goes by file because Windows caps command lines at 32k characters.
      withTempDir(async (dir) => {
        const systemFile = path.join(dir, 'system.md');
        await writeFile(systemFile, request.system, 'utf8');
        const output = await runCli({ bin, args: claudeArgs(request, systemFile), stdin: request.prompt, cwd: dir, ...options });
        return parseClaudeOutput(output.stdout, output.stderr, output.exitCode);
      }),
  };
}
