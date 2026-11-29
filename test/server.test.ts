// The HTTP surface end to end, over a real socket, with fake providers in place of the CLIs.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createBridge } from '../src/server.ts';
import { ProviderError } from '../src/providers/types.ts';
import { echo, fakeProvider } from './fakes.ts';

const anthropic = fakeProvider('anthropic');
const openai = fakeProvider('openai', (request) => (request.prompt === 'fail' ? new ProviderError('not logged in', false, 503) : echo(request)));
const { newServer } = createBridge({
  providers: [anthropic, openai],
  defaultProvider: 'anthropic',
  auth: { token: '', localTokens: ['local-bridge-token'] },
  concurrency: 2,
  timeoutMs: 5_000,
  log: () => undefined,
});
const server = newServer();
let base = '';

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const headers = { authorization: 'Bearer local-bridge-token', 'content-type': 'application/json' };
const post = (path: string, body: unknown, extra: Record<string, string> = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });

test('healthz is open and lists the providers', async () => {
  const health = (await (await fetch(`${base}/healthz`)).json()) as { ok: boolean; providers: { id: string }[] };
  assert.equal(health.ok, true);
  assert.deepEqual(health.providers.map((p) => p.id), ['anthropic', 'openai']);
});

test('models list in the OpenAI shape, behind the token', async () => {
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);
  const models = (await (await fetch(`${base}/v1/models`, { headers })).json()) as { object: string; data: { id: string; owned_by: string }[] };
  assert.equal(models.object, 'list');
  assert.deepEqual(models.data.map((m) => m.id), ['anthropic/default', 'openai/default']);
});

test('local tokens are refused through a proxy or tunnel', async () => {
  const response = await post('/v1/complete', { prompt: 'x' }, { 'x-forwarded-for': '203.0.113.7' });
  assert.equal(response.status, 401);
});

test('/v1/complete keeps its shape: 200, result fields, errors in the body', async () => {
  const ok = (await (await post('/v1/complete', { prompt: 'hi', model: 'openai/gpt-5.5' })).json()) as Record<string, unknown>;
  assert.equal(ok.text, 'echo: hi');
  assert.equal(ok.provider, 'openai');
  assert.equal(ok.model, 'gpt-5.5');
  for (const field of ['stopReason', 'costUsd', 'durationMs', 'usage']) assert.ok(field in ok, field);
  const failed = await post('/v1/complete', { prompt: 'fail', provider: 'openai' });
  assert.equal(failed.status, 200);
  assert.deepEqual(await failed.json(), { error: 'not logged in', retryable: false });
  const invalid = await post('/v1/complete', { system: 'only' });
  assert.equal(invalid.status, 400);
  assert.match(((await invalid.json()) as { error: string }).error, /prompt/);
});

test('/v1/chat/completions answers like OpenAI, with real error statuses', async () => {
  const response = await post('/v1/chat/completions', { model: 'anthropic/sonnet', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { object: string; model: string; choices: { message: { content: string }; finish_reason: string }[]; usage: { total_tokens: number } };
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'anthropic/sonnet');
  assert.equal(body.choices[0]?.message.content, 'echo: hi');
  assert.equal(body.choices[0]?.finish_reason, 'stop');
  assert.equal(body.usage.total_tokens, 5);
  assert.equal(anthropic.calls.at(-1)?.model, 'sonnet');

  const failed = await post('/v1/chat/completions', { model: 'openai/x', messages: [{ role: 'user', content: 'fail' }] });
  assert.equal(failed.status, 503);
  assert.equal(((await failed.json()) as { error: { message: string } }).error.message, 'not logged in');

  const refused = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }], n: 3 });
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as { error: { type: string } }).error.type, 'invalid_request_error');
});

test('/v1/chat/completions streams server-sent events ending in [DONE]', async () => {
  const response = await post('/v1/chat/completions', { model: 'openai/x', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] });
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const events = (await response.text()).split('\n\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
  assert.equal(events.at(-1), '[DONE]');
  const chunks = events.slice(0, -1).map((event) => JSON.parse(event) as { choices: { delta: { content?: string }; finish_reason: string | null }[]; usage?: { total_tokens: number } });
  assert.equal(chunks[0]?.choices[0]?.delta.content, 'echo: hi');
  assert.equal(chunks[1]?.choices[0]?.finish_reason, 'stop');
  assert.equal(chunks[2]?.usage?.total_tokens, 5);

  const failed = await post('/v1/chat/completions', { model: 'openai/x', stream: true, messages: [{ role: 'user', content: 'fail' }] });
  const text = await failed.text();
  assert.match(text, /"message":"not logged in"/);
  assert.match(text, /data: \[DONE\]/);
});

test('unknown routes are 404', async () => {
  assert.equal((await fetch(`${base}/v1/embeddings`, { method: 'POST', headers })).status, 404);
});
