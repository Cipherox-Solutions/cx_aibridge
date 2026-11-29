#!/usr/bin/env node
// cx-aibridge: an HTTP door to the AI CLIs signed in on this machine (Claude Code, Codex, Gemini),
// so apps and containers get real model calls with no API key. See README.md.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { authorized, fromOutside, isLoopbackHost, MIN_EXPOSED_TOKEN, type AuthConfig } from './auth.ts';
import { readConfig } from './config.ts';
import { chatChunks, chatCompletion, chatError, chatId } from './openai-format.ts';
import { anthropicProvider } from './providers/anthropic.ts';
import { googleProvider } from './providers/google.ts';
import { openaiProvider } from './providers/openai.ts';
import { ProviderError, type CompletionResult, type Provider, type ProviderId } from './providers/types.ts';
import { Queue } from './queue.ts';
import { parseChatBody, parseCompleteBody, type Call } from './requests.ts';
import { BadRequest, Router } from './routing.ts';

const HEARTBEAT_MS = 15_000;
const BODY_LIMIT = 8 * 1024 * 1024;

export interface BridgeOptions {
  providers: readonly Provider[];
  defaultProvider: ProviderId;
  auth: AuthConfig;
  concurrency: number;
  timeoutMs: number;
  log?: (entry: Record<string, unknown>) => void;
}

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new BadRequest('body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('body is not valid JSON');
  }
}

const asProviderError = (error: unknown): ProviderError =>
  error instanceof ProviderError ? error : new ProviderError(error instanceof Error ? error.message : String(error), true, 500);

// Aborts the CLI when the caller hangs up before the answer is sent.
function abortOnHangUp(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller.signal;
}

// One bridge, any number of listening servers: they share the per-provider queues.
export function createBridge(options: BridgeOptions): { newServer: () => Server; router: Router } {
  const router = new Router(options.providers, options.defaultProvider);
  const queues = new Map(options.providers.map((provider) => [provider.id, new Queue(options.concurrency)]));
  const log = options.log ?? ((entry) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry })));

  async function execute(call: Call, signal: AbortSignal): Promise<CompletionResult> {
    const queue = queues.get(call.provider.id);
    if (!queue) throw new Error(`no queue for provider ${call.provider.id}`);
    const started = Date.now();
    const tag = { provider: call.provider.id, model: call.request.model ?? 'default', project: call.project || undefined, purpose: call.purpose };
    try {
      const result = await queue.run(() => call.provider.run(call.request, { timeoutMs: options.timeoutMs, signal }));
      log({ ...tag, ms: Date.now() - started, costUsd: result.costUsd, chars: result.text.length });
      return result;
    } catch (error) {
      const failure = asProviderError(error);
      log({ ...tag, ms: Date.now() - started, error: failure.message });
      throw failure;
    }
  }

  // The bridge's own API. Headers go out at once and a space every 15 s keeps long calls alive
  // through HTTP idle timeouts; leading whitespace is valid JSON, so failures travel in the body.
  async function complete(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const call = parseCompleteBody(await readJson(req), router);
    const signal = abortOnHangUp(res);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    const beat = setInterval(() => res.write(' '), HEARTBEAT_MS);
    try {
      const result = await execute(call, signal);
      res.end(JSON.stringify({ ...result, provider: call.provider.id, model: call.request.model ?? 'default' }));
    } catch (error) {
      const failure = asProviderError(error);
      res.end(JSON.stringify({ error: failure.message, retryable: failure.retryable }));
    } finally {
      clearInterval(beat);
    }
  }

  // OpenAI Chat Completions. Without streaming the status waits for the answer, so errors get a real
  // status code; callers need a long client timeout. With streaming, SSE comments keep the line alive.
  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const call = parseChatBody(await readJson(req), router);
    const signal = abortOnHangUp(res);
    const id = chatId();
    if (!call.stream) {
      try {
        sendJson(res, 200, chatCompletion(id, call.model, await execute(call, signal)));
      } catch (error) {
        const failure = asProviderError(error);
        if (!res.writableEnded && !res.destroyed) sendJson(res, failure.status, chatError(failure.message, failure.status, failure));
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
    const beat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    try {
      const result = await execute(call, signal);
      for (const chunk of chatChunks(id, call.model, result, call.includeUsage)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    } catch (error) {
      const failure = asProviderError(error);
      res.write(`data: ${JSON.stringify(chatError(failure.message, failure.status, failure))}\n\n`);
    } finally {
      clearInterval(beat);
      res.end('data: [DONE]\n\n');
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = (req.url ?? '/').split('?')[0];
    const openaiStyle = url !== '/v1/complete';
    const fail = (status: number, message: string): void => sendJson(res, status, openaiStyle ? chatError(message, status) : { error: message });

    if (req.method === 'GET' && url === '/healthz') {
      const providers = options.providers.map((provider) => ({ id: provider.id, bin: provider.bin, active: queues.get(provider.id)?.active ?? 0, queued: queues.get(provider.id)?.queued ?? 0 }));
      return sendJson(res, 200, { ok: true, defaultProvider: router.defaultProvider, providers });
    }
    const known = (req.method === 'GET' && url === '/v1/models') || (req.method === 'POST' && (url === '/v1/complete' || url === '/v1/chat/completions'));
    if (!known) return fail(404, 'not found');
    if (!authorized(req.headers.authorization, fromOutside(req), options.auth)) {
      return fail(401, options.auth.token ? 'unauthorized' : 'unauthorized (from outside this machine, set BRIDGE_TOKEN and use it)');
    }
    try {
      if (url === '/v1/models') {
        return sendJson(res, 200, { object: 'list', data: router.modelIds().map((model) => ({ id: model, object: 'model', created: 0, owned_by: model.split('/')[0] })) });
      }
      if (url === '/v1/complete') return await complete(req, res);
      return await chat(req, res);
    } catch (error) {
      if (!(error instanceof BadRequest)) throw error;
      if (res.headersSent) throw new Error(`bad request after headers were sent: ${error.message}`);
      return fail(400, error.message);
    }
  }

  const newServer = (): Server => {
    const server = createServer((req, res) => {
      route(req, res).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log({ error: `internal: ${message}` });
        if (!res.headersSent) sendJson(res, 500, chatError(`internal error: ${message}`, 500));
        else res.end();
      });
    });
    server.requestTimeout = 0; // calls may run for many minutes
    return server;
  };
  return { newServer, router };
}

const PROVIDER_FACTORIES: Record<ProviderId, () => Provider> = {
  anthropic: () => anthropicProvider(),
  openai: () => openaiProvider(),
  google: () => googleProvider(),
};

function main(): void {
  const config = readConfig();
  const log = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
  if (!isLoopbackHost(config.host) && config.auth.token.length < MIN_EXPOSED_TOKEN) {
    throw new Error(`BRIDGE_HOST=${config.host} is reachable from other machines: set BRIDGE_TOKEN to a random value of at least ${MIN_EXPOSED_TOKEN} characters`);
  }
  const providers = config.providers.map((id) => PROVIDER_FACTORIES[id]());
  const bridge = createBridge({ ...config, providers, log });
  let failedPorts = 0;
  for (const port of config.ports) {
    bridge
      .newServer()
      .on('error', (error: NodeJS.ErrnoException) => {
        log({ port, error: error.code === 'EADDRINUSE' ? `port ${port} is taken (another bridge already running?)` : error.message });
        if (++failedPorts === config.ports.length) process.exit(1);
      })
      .listen(port, config.host, () => log({ msg: `aibridge on ${config.host}:${port}`, providers: providers.map((p) => `${p.id}=${p.bin}`), concurrency: config.concurrency }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
