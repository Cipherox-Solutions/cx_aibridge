import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { authorized, DEFAULT_LOCAL_TOKEN, fromOutside, isLoopbackHost, isPrivateAddress, localTokensFrom } from '../src/auth.ts';

const local = { token: '', localTokens: localTokensFrom('extra-token') };

test('local tokens work only from this machine and its containers', () => {
  for (const token of [DEFAULT_LOCAL_TOKEN, 'extra-token']) {
    assert.equal(authorized(`Bearer ${token}`, false, local), true);
    assert.equal(authorized(`Bearer ${token}`, true, local), false);
  }
  assert.equal(authorized('Bearer nope', false, local), false);
  assert.equal(authorized(undefined, false, local), false);
  assert.equal(authorized('Bearer ', false, { token: '', localTokens: [''] }), false);
});

test('BRIDGE_TOKEN works from anywhere', () => {
  const long = 'x'.repeat(40);
  assert.equal(authorized(`Bearer ${long}`, true, { token: long, localTokens: [] }), true);
  assert.equal(authorized(`Bearer ${long}y`, true, { token: long, localTokens: [] }), false);
});

test('private and loopback addresses', () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('::ffff:172.17.0.2'), true);
  assert.equal(isPrivateAddress('192.168.1.9'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('not an ip'), false);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
});

// A web page that rebinds its domain to 127.0.0.1 looks local, but a browser sends Origin on every POST.
test('a call from a web page counts as outside', () => {
  const request = (headers: Record<string, string>) => ({ headers, socket: { remoteAddress: '127.0.0.1' } }) as unknown as IncomingMessage;
  assert.equal(fromOutside(request({})), false);
  assert.equal(fromOutside(request({ origin: 'http://rebound.example:7788' })), true);
  assert.equal(fromOutside(request({ origin: 'null' })), true);
});
