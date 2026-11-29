import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChatBody, parseCompleteBody, toPrompt } from '../src/requests.ts';
import { BadRequest, Router } from '../src/routing.ts';
import { fakeProvider } from './fakes.ts';

const router = new Router([fakeProvider('anthropic'), fakeProvider('openai'), fakeProvider('google', undefined, { schema: false, effort: false, webTools: false })], 'anthropic');
const bad = (fn: () => unknown, pattern: RegExp): void => assert.throws(fn, (error: unknown) => error instanceof BadRequest && pattern.test(error.message));

test('routing: provider/model, bare model, default and refusals', () => {
  assert.deepEqual(pick(router.route('openai/gpt-5.5', undefined)), ['openai', 'gpt-5.5']);
  assert.deepEqual(pick(router.route('sonnet', undefined)), ['anthropic', 'sonnet']);
  assert.deepEqual(pick(router.route('google/default', undefined)), ['google', undefined]);
  assert.deepEqual(pick(router.route(undefined, 'openai')), ['openai', undefined]);
  assert.deepEqual(pick(router.route('anthropic/claude-opus-5-5[1m]', undefined)), ['anthropic', 'claude-opus-5-5[1m]']);
  bad(() => router.route('mistral/large', undefined), /unknown provider "mistral"/);
  bad(() => router.route('openai/gpt', 'google'), /contradicts/);
  bad(() => router.route('bad name;', undefined), /characters/);
  bad(() => router.route('openai/--dangerously-bypass-approvals-and-sandbox', undefined), /characters/);
  bad(() => router.route('google/-y', undefined), /characters/);
  bad(() => router.route('--yolo', undefined), /characters/);
  bad(() => new Router([fakeProvider('anthropic')], 'anthropic').route('openai/x', undefined), /not enabled/);
  assert.throws(() => new Router([fakeProvider('openai')], 'anthropic'), /default provider/);
});

const pick = (route: { provider: { id: string }; model: string | undefined }): [string, string | undefined] => [route.provider.id, route.model];

test('/v1/complete body: prompt or messages, the old shape still works', () => {
  assert.equal(parseCompleteBody({ system: 's', prompt: 'hi' }, router).request.prompt, 'hi');
  assert.equal(parseCompleteBody({ messages: [{ role: 'user', content: 'hi' }] }, router).request.prompt, 'hi');
  const folded = parseCompleteBody({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] }, router);
  assert.match(folded.request.prompt, /<assistant>\nb\n<\/assistant>/);
  const call = parseCompleteBody({ prompt: 'x', model: 'sonnet', effort: 'high', schema: { type: 'object' }, project: 'p', purpose: 'q' }, router);
  assert.equal(call.provider.id, 'anthropic');
  assert.deepEqual([call.request.model, call.request.effort, call.project, call.purpose], ['sonnet', 'high', 'p', 'q']);
  assert.equal(parseCompleteBody({ prompt: 'x', provider: 'openai' }, router).provider.id, 'openai');
  bad(() => parseCompleteBody({ system: 's' }, router), /prompt/);
  bad(() => parseCompleteBody({ prompt: 'x', effort: 'huge' }, router), /effort/);
  bad(() => parseCompleteBody({ prompt: 'x', provider: 'mistral' }, router), /provider must be/);
  bad(() => parseCompleteBody([], router), /JSON object/);
});

test('/v1/complete: only the web tools, and only when asked', () => {
  assert.equal(parseCompleteBody({ prompt: 'x' }, router).request.webTools, false);
  assert.equal(parseCompleteBody({ prompt: 'x', tools: ['WebSearch'] }, router).request.webTools, true);
  bad(() => parseCompleteBody({ prompt: 'x', tools: ['Bash'] }, router), /tools may only/);
  bad(() => parseCompleteBody({ prompt: 'x', tools: 'WebSearch' }, router), /tools may only/);
});

test('a provider that cannot do structured output or effort refuses up front', () => {
  bad(() => parseCompleteBody({ prompt: 'x', model: 'google/default', schema: { type: 'object' } }, router), /google provider does not support structured/);
  bad(() => parseCompleteBody({ prompt: 'x', model: 'google/default', effort: 'low' }, router), /google provider does not support effort/);
  bad(() => parseCompleteBody({ prompt: 'x', model: 'google/default', tools: ['WebSearch'] }, router), /google provider does not support web tools/);
});

test('/v1/chat/completions body: system parts, text parts, response_format and effort', () => {
  const call = parseChatBody(
    {
      model: 'openai/gpt-5.5',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'developer', content: [{ type: 'text', text: 'in English' }] },
        { role: 'user', content: 'hi' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } },
      reasoning_effort: 'minimal',
      temperature: 0.2,
      max_tokens: 50,
      stream: true,
      stream_options: { include_usage: true },
    },
    router,
  );
  assert.equal(call.provider.id, 'openai');
  assert.equal(call.request.system, 'be brief\n\nin English');
  assert.equal(call.request.prompt, 'hi');
  assert.deepEqual(call.request.schema, { type: 'object' });
  assert.equal(call.request.effort, 'low');
  assert.equal(call.model, 'openai/gpt-5.5');
  assert.equal(call.stream, true);
  assert.equal(call.includeUsage, true);
  assert.equal(parseChatBody({ messages: [{ role: 'user', content: 'x' }] }, router).model, 'anthropic/default');
  assert.equal(parseChatBody({ messages: [{ role: 'user', content: 'x' }], web_search_options: {} }, router).request.webTools, true);
});

test('/v1/chat/completions refuses what a CLI cannot honour', () => {
  const user = [{ role: 'user', content: 'x' }];
  bad(() => parseChatBody({ messages: user, tools: [{ type: 'function', function: { name: 'f' } }] }, router), /function calling/);
  bad(() => parseChatBody({ messages: user, n: 2 }, router), /n must be 1/);
  bad(() => parseChatBody({ messages: user, logprobs: true }, router), /logprobs/);
  bad(() => parseChatBody({ messages: user, modalities: ['text', 'audio'] }, router), /text output/);
  bad(() => parseChatBody({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }, router), /text content/);
  bad(() => parseChatBody({ messages: [{ role: 'system', content: 'only system' }] }, router), /user message/);
  bad(() => parseChatBody({ messages: user, response_format: { type: 'json_object' } }, router), /text or json_schema/);
  bad(() => parseChatBody({ messages: user, reasoning_effort: 'huge' }, router), /reasoning_effort/);
  bad(() => parseChatBody({ messages: [{ role: 'tool', content: 'x' }] }, router), /role/);
  assert.doesNotThrow(() => parseChatBody({ messages: user, tools: [] }, router));
});

test('toPrompt passes one user message through untouched', () => {
  assert.equal(toPrompt([{ role: 'user', content: 'q' }]), 'q');
});
