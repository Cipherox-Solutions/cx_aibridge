// Gemini through the Gemini CLI (`gemini -p`), signed in with a Google account.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { looksSignedOut, npmGlobalBin, runCli, snippet, withTempDir } from './cli.ts';
import { ProviderError, type CompletionRequest, type CompletionResult, type Provider, type RunOptions } from './types.ts';

export function geminiBin(env = process.env, platform = process.platform): string {
  return env.GEMINI_BIN || npmGlobalBin('@google/gemini-cli', 'gemini', env, platform) || 'gemini';
}

// D-0002: an admin-tier policy outranks the operator's own settings: every tool is denied, the web ones
// allowed back only when the call asks for them.
export function geminiPolicy(webTools: boolean): string {
  const rules = ['[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 900\n'];
  if (webTools) {
    for (const tool of ['google_web_search', 'web_fetch']) rules.push(`[[rule]]\ntoolName = "${tool}"\ndecision = "allow"\npriority = 999\n`);
  }
  return rules.join('\n');
}

export function geminiArgs(request: CompletionRequest, policyFile: string): string[] {
  const args = ['-p', '', '--output-format', 'json', '--skip-trust', '--admin-policy', policyFile, '--extensions', 'none', '--allowed-mcp-server-names', ''];
  if (request.model) args.push('--model', request.model);
  return args;
}

interface GeminiJson {
  response?: unknown;
  error?: { message?: string; code?: number | string };
  stats?: { models?: Record<string, { tokens?: { prompt?: number; candidates?: number; cached?: number } }> };
}

export function parseGeminiOutput(stdout: string, stderr: string, exitCode: number | null, durationMs: number): CompletionResult {
  let parsed: GeminiJson;
  try {
    parsed = JSON.parse(stdout) as GeminiJson;
  } catch {
    throw new ProviderError(`gemini exited ${exitCode}: ${snippet(stderr || stdout)}`, true);
  }
  if (parsed.error) {
    const message = parsed.error.message ?? 'gemini reported an error';
    const signedOut = looksSignedOut(message);
    throw new ProviderError(message, !signedOut, signedOut ? 503 : 502);
  }
  if (typeof parsed.response !== 'string') throw new ProviderError(`gemini exited ${exitCode}: unexpected output`, true);
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const model of Object.values(parsed.stats?.models ?? {})) {
    const cached = model.tokens?.cached ?? 0;
    usage.inputTokens += (model.tokens?.prompt ?? 0) - cached;
    usage.outputTokens += model.tokens?.candidates ?? 0;
    usage.cacheReadTokens += cached;
  }
  return { text: parsed.response, structured: undefined, stopReason: 'end_turn', costUsd: null, durationMs, usage };
}

export function googleProvider(bin = geminiBin()): Provider {
  return {
    id: 'google',
    bin,
    supports: { schema: false, effort: false, webTools: true },
    models: ['default'],
    run: (request: CompletionRequest, options: RunOptions) =>
      withTempDir(async (dir) => {
        const systemFile = path.join(dir, 'system.md');
        const policyFile = path.join(dir, 'policy.toml');
        await writeFile(systemFile, request.system || 'You are a helpful assistant.', 'utf8');
        await writeFile(policyFile, geminiPolicy(request.webTools), 'utf8');
        const started = Date.now();
        // GEMINI_SYSTEM_MD replaces the CLI's own agent prompt entirely.
        const env = { ...process.env, GEMINI_SYSTEM_MD: systemFile };
        const output = await runCli({ bin, args: geminiArgs(request, policyFile), stdin: request.prompt, cwd: dir, env, ...options });
        return parseGeminiOutput(output.stdout, output.stderr, output.exitCode, Date.now() - started);
      }),
  };
}
