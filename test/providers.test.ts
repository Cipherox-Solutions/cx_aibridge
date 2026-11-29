import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeArgs, claudeBin, parseClaudeOutput } from '../src/providers/anthropic.ts';
import { commandLine, killTreeCommand, looksSignedOut, npmGlobalBin, runCli } from '../src/providers/cli.ts';
import { geminiArgs, geminiPolicy, parseGeminiOutput } from '../src/providers/google.ts';
import { CODEX_DISABLED_FEATURES, codexArgs, parseCodexOutput } from '../src/providers/openai.ts';
import { ProviderError, type CompletionRequest } from '../src/providers/types.ts';

const plain: CompletionRequest = { system: 's', prompt: 'p', webTools: false };
const valueAfter = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];
const isProviderError = (retryable: boolean, status?: number) => (error: unknown) =>
  error instanceof ProviderError && error.retryable === retryable && (status === undefined || error.status === status);

test('claude: a plain model call, web tools only when asked', () => {
  const args = claudeArgs(plain, 'sys.md');
  assert.deepEqual(args.slice(0, 3), ['-p', '--output-format', 'json']);
  assert.equal(valueAfter(args, '--tools'), '');
  assert.equal(valueAfter(args, '--setting-sources'), '');
  assert.ok(args.includes('--strict-mcp-config') && !args.includes('--allowedTools'));
  const web = claudeArgs({ ...plain, webTools: true, model: 'sonnet', effort: 'high', schema: { type: 'object' } }, 'sys.md');
  assert.equal(valueAfter(web, '--tools'), 'WebSearch,WebFetch');
  assert.equal(valueAfter(web, '--allowedTools'), 'WebSearch,WebFetch');
  assert.equal(valueAfter(web, '--model'), 'sonnet');
  assert.equal(valueAfter(web, '--json-schema'), '{"type":"object"}');
  assert.equal(claudeBin({ CLAUDE_BIN: '/x' }), '/x');
  assert.equal(claudeBin({}, 'linux'), 'claude');
});

test('claude: output parsing; signed out is not retryable', () => {
  const ok = parseClaudeOutput(JSON.stringify({ result: 'hello', usage: { input_tokens: 3, cache_read_input_tokens: 2 }, total_cost_usd: 0.1 }), '', 0);
  assert.equal(ok.text, 'hello');
  assert.deepEqual([ok.usage.inputTokens, ok.usage.cacheReadTokens, ok.costUsd], [3, 2, 0.1]);
  assert.throws(() => parseClaudeOutput(JSON.stringify({ result: 'Not logged in', is_error: true }), '', 1), isProviderError(false, 503));
  assert.throws(() => parseClaudeOutput(JSON.stringify({ result: 'overloaded', is_error: true }), '', 1), isProviderError(true, 502));
  assert.throws(() => parseClaudeOutput('garbage', 'boom', 1), isProviderError(true));
});

test('codex: locked down, read-only, no user config; effort, schema and web map over', () => {
  const args = codexArgs({ ...plain, model: 'gpt-5.5', effort: 'max', schema: { type: 'object' } }, 'C:\\tmp\\x', 'C:\\tmp\\x\\system.md', 'C:\\tmp\\x\\schema.json');
  assert.equal(args[0], 'exec');
  for (const flag of ['--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) assert.ok(args.includes(flag), flag);
  assert.equal(valueAfter(args, '-s'), 'read-only');
  for (const feature of CODEX_DISABLED_FEATURES) assert.ok(args.some((arg, i) => arg === feature && args[i - 1] === '--disable'), feature);
  assert.ok(args.includes('model_instructions_file="C:/tmp/x/system.md"'));
  assert.ok(args.includes('web_search="disabled"'));
  assert.ok(args.includes('model_reasoning_effort="xhigh"'));
  assert.equal(valueAfter(args, '--output-schema'), 'C:\\tmp\\x\\schema.json');
  assert.equal(args.at(-1), '-');
  assert.ok(codexArgs({ ...plain, webTools: true }, '/d', '/d/s.md', null).includes('web_search="live"'));
});

const codexEvents = (...events: object[]): string => events.map((event) => JSON.stringify(event)).join('\n');

test('codex: the last agent message is the answer; item notices are not failures', () => {
  const stdout = codexEvents(
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '{"colour":"blue"}' } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } },
  );
  const result = parseCodexOutput(stdout, '', 0, 9, true);
  assert.deepEqual(result.structured, { colour: 'blue' });
  assert.deepEqual([result.usage.inputTokens, result.usage.cacheReadTokens, result.usage.outputTokens, result.costUsd], [60, 40, 5, null]);
  assert.equal(parseCodexOutput(stdout, '', 0, 9, false).structured, undefined);
});

test('codex: failures say whether to retry', () => {
  assert.throws(() => parseCodexOutput(codexEvents({ type: 'error', message: '401 Unauthorized' }), '', 1, 1, false), isProviderError(false, 503));
  assert.throws(() => parseCodexOutput(codexEvents({ type: 'turn.failed', error: { message: 'stream disconnected' } }), '', 1, 1, false), isProviderError(true, 502));
  assert.throws(() => parseCodexOutput(codexEvents({ type: 'turn.failed', error: { message: 'invalid_json_schema: required' } }), '', 1, 1, true), isProviderError(false, 400));
  assert.throws(() => parseCodexOutput(codexEvents({ type: 'turn.completed', usage: {} }), '', 0, 1, false), isProviderError(true));
  const notJson = codexEvents({ type: 'item.completed', item: { type: 'agent_message', text: 'blue' } });
  assert.throws(() => parseCodexOutput(notJson, '', 0, 1, true), isProviderError(true));
});

test('gemini: every tool denied by an admin policy, web tools allowed back only when asked', () => {
  const args = geminiArgs({ ...plain, model: 'gemini-2.5-pro' }, 'policy.toml');
  assert.equal(valueAfter(args, '-p'), '');
  assert.equal(valueAfter(args, '--admin-policy'), 'policy.toml');
  assert.equal(valueAfter(args, '--extensions'), 'none');
  assert.equal(valueAfter(args, '--model'), 'gemini-2.5-pro');
  assert.match(geminiPolicy(false), /toolName = "\*"\ndecision = "deny"/);
  assert.doesNotMatch(geminiPolicy(false), /allow/);
  assert.match(geminiPolicy(true), /toolName = "google_web_search"\ndecision = "allow"/);
});

test('gemini: output parsing; the missing sign-in is not retryable', () => {
  const ok = parseGeminiOutput(JSON.stringify({ response: 'blue', stats: { models: { 'gemini-2.5-pro': { tokens: { prompt: 10, candidates: 2, cached: 4 } } } } }), '', 0, 5);
  assert.deepEqual([ok.text, ok.usage.inputTokens, ok.usage.outputTokens, ok.usage.cacheReadTokens], ['blue', 6, 2, 4]);
  const signedOut = JSON.stringify({ error: { type: 'Error', message: 'Please set an Auth method in your settings.json', code: 41 } });
  assert.throws(() => parseGeminiOutput(signedOut, '', 41, 1), isProviderError(false, 503));
  assert.throws(() => parseGeminiOutput('nope', '', 1, 1), isProviderError(true));
});

test('cli helpers: npm scripts run through node, never a shell', () => {
  assert.deepEqual(commandLine('/x/codex.js', ['a']), { file: process.execPath, args: ['/x/codex.js', 'a'] });
  assert.deepEqual(commandLine('claude', ['a']), { file: 'claude', args: ['a'] });
  assert.equal(npmGlobalBin('@openai/codex', 'codex', {}, 'linux'), null);
  assert.equal(npmGlobalBin('@nobody/nothing', 'x', { APPDATA: 'Z:\\nowhere' }, 'win32'), null);
  assert.equal(looksSignedOut('Not logged in · Please run /login'), true);
  assert.equal(looksSignedOut('rate limited'), false);
});

test('cli helpers: a timeout ends the whole process tree', async () => {
  assert.deepEqual(killTreeCommand(42), { file: 'taskkill', args: ['/pid', '42', '/T', '/F'] });
  // A node parent whose child would outlive it: the timeout must still end the call promptly.
  const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000);";
  const started = Date.now();
  await assert.rejects(
    runCli({ bin: process.execPath, args: ['-e', script], stdin: '', cwd: process.cwd(), timeoutMs: 500, signal: new AbortController().signal }),
    isProviderError(true, 504),
  );
  assert.ok(Date.now() - started < 5_000);
});
