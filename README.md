# aibridge

An HTTP API in front of the AI command-line tools signed in on your machine: **Claude Code**, **OpenAI Codex** and **Google Gemini CLI**. Your apps, scripts and containers get real model calls through one OpenAI-compatible endpoint, with no API keys in them.

- **One API, three providers.** Pick the model the OpenRouter way: `anthropic/sonnet`, `openai/gpt-5.5`, `google/gemini-2.5-pro`.
- **OpenAI-compatible.** `POST /v1/chat/completions` and `GET /v1/models` work with the official OpenAI SDKs and the tools built on them. Streaming is supported.
- **Structured output.** Send a JSON Schema and get parsed JSON back (Claude and Codex).
- **Locked down.** Every call runs in an empty temporary folder with no session, none of your CLI settings, and no tools that touch the machine: no shell, no file access, no MCP servers, no sub-agents. Web search is the only tool, and only when a call asks for it (Claude and Gemini).
- **No runtime dependencies.** One Node process, about a thousand lines of TypeScript.

> [!WARNING]
> **This is for your own machine and your own development work.** The bridge uses the subscription you signed in to each CLI with: your Claude, ChatGPT or Google account. Don't use it to serve other people or to run production traffic, and don't share your bridge with other users. Each provider's terms decide what your subscription may be used for, so read them. For production, call the providers' APIs with API keys.

## How it works

```
your app ──HTTP──▶ aibridge ──spawns──▶ claude -p   (Claude account)
                              ├────▶ codex exec   (ChatGPT account)
                              └────▶ gemini -p    (Google account)
```

Each request starts one CLI process in a fresh temporary folder. The system prompt goes in by file, the conversation by stdin, and the CLI's JSON output comes back as the answer. The CLI keeps no conversation between calls, so earlier turns are folded into the prompt. Calls run up to `BRIDGE_CONCURRENCY` at a time per provider; the rest wait in a queue.

## Requirements

- Node.js 22.18 or later. It runs the TypeScript source directly, with no build step.
- At least one of these CLIs, installed and signed in:

| Provider | CLI | Install | Sign in |
|---|---|---|---|
| `anthropic` | Claude Code | `npm i -g @anthropic-ai/claude-code` | run `claude`, then `/login` |
| `openai` | Codex | `npm i -g @openai/codex` | `codex login` (ChatGPT account) |
| `google` | Gemini CLI | `npm i -g @google/gemini-cli` | run `gemini`, choose *Login with Google* |

Tested with Claude Code 2.1.332 and Codex 0.172.0. The Gemini adapter targets Gemini CLI 0.64.0 but has not yet run signed in. The Codex lockdown names Codex features to switch off, and those names change between releases. After upgrading a CLI, run the live tests below.

## Run

```bash
git clone https://github.com/Cipherox-Solutions/cx_aibridge.git
cd cx_aibridge
node src/server.ts
```

It listens on `127.0.0.1:7788`. On Windows, `scripts\start.cmd` starts it in the background and logs to `aibridge.log`.

```bash
curl http://127.0.0.1:7788/healthz
```

## Call it

### With an OpenAI SDK

```ts
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://127.0.0.1:7788/v1', apiKey: 'local-bridge-token', timeout: 20 * 60_000 });

const answer = await client.chat.completions.create({
  model: 'anthropic/sonnet',
  messages: [
    { role: 'system', content: 'You are a terse assistant.' },
    { role: 'user', content: 'Name three prime numbers.' },
  ],
});
console.log(answer.choices[0].message.content);
```

A CLI call can take minutes, so give the client a long timeout or use `stream: true`. A streamed call sends a keep-alive comment every 15 seconds, then the whole answer in a single chunk.

Supported request fields:

| Field | Meaning |
|---|---|
| `model` | `provider/model`, or a bare model for the default provider. `provider/default` uses the CLI's own default. |
| `messages` | `system`, `developer`, `user` and `assistant` messages. Content is a string or a list of text parts. |
| `response_format` | `{ "type": "json_schema", "json_schema": { "schema": {...} } }` for structured output. |
| `reasoning_effort` | `minimal`, `low`, `medium`, `high` or `xhigh`. |
| `web_search_options` | Present: the model may search and read the web. |
| `stream`, `stream_options.include_usage` | Server-sent events. |

The bridge refuses with `400` what it cannot honour: function calling (`tools`), `n` above 1, `logprobs`, images or audio, and `response_format` of type `json_object`. It accepts and ignores the sampling fields the CLIs do not expose: `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `seed`, the penalties, `user`, `metadata`.

Errors use the OpenAI shape, `{ "error": { "message", "type", "code" } }`, with a real status code. `503` means a CLI is missing or signed out (fix it, then retry). `502` and `504` mean the call failed or timed out, and a retry may work.

### With the bridge's own endpoint

`POST /v1/complete` is simpler and also returns cost and cache usage:

```
POST /v1/complete
Authorization: Bearer local-bridge-token

{ "system": "...", "prompt": "...",              // or "messages": [{ "role": "user", "content": "..." }]
  "model": "openai/gpt-5.5",                      // or "provider": "openai" with a bare model
  "effort": "medium",                             // low | medium | high | xhigh | max
  "schema": { ...JSON Schema... },                // structured output
  "tools": ["WebSearch", "WebFetch"],             // the web, nothing else
  "project": "my-app", "purpose": "summary" }     // labels for the log
```

Answer: `{ text, structured, stopReason, provider, model, costUsd, durationMs, usage }`, or `{ error, retryable }`. The status is `200` either way once the call has started, because the bridge sends a space every 15 seconds to keep long calls alive. JSON parsers ignore leading spaces. `costUsd` is what Claude Code reports; the other CLIs report none.

### What each provider supports

| | `anthropic` | `openai` | `google` |
|---|---|---|---|
| Structured output | yes | yes, strict schemas only | no (refused) |
| Effort | yes | yes (`max` runs as `xhigh`) | no (refused) |
| Web search | search and fetch | no (refused) | search and fetch, untested |
| Lockdown proven by the live test | yes | yes | not yet: off by default |

Codex 0.172 runs web search through its code mode, which the lockdown keeps off, so `openai` refuses web tools with `400` rather than answering without them.

Codex structured output follows OpenAI's strict mode: every property must be listed in `required`, and every object needs `"additionalProperties": false`.

The `google` provider is off until you add it to `BRIDGE_PROVIDERS`. Its tool lockdown is an admin policy that denies every tool. Before you rely on it, run the live tests with Gemini signed in.

## From containers

Containers reach the host's bridge through `host.docker.internal`. On Docker Desktop that name also resolves to an IPv6 address that can time out, so if calls hang, use the IPv4 address it resolves to or run a small proxy on the Docker network. Requests from private networks (`10/8`, `172.16/12`, `192.168/16`) count as local:

```yaml
services:
  app:
    environment:
      OPENAI_BASE_URL: http://host.docker.internal:7788/v1
      OPENAI_API_KEY: local-bridge-token
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

The bridge listens on `127.0.0.1` by default. On Docker Desktop that is enough. On Linux, either set `BRIDGE_HOST` to the Docker bridge address with a strong `BRIDGE_TOKEN`, or run a small TCP proxy container on the host network.

## Tokens

- `local-bridge-token`, and any token in `BRIDGE_LOCAL_TOKENS`, is accepted only from this machine and private networks. It is never accepted through a proxy or tunnel (any `X-Forwarded-*` or `Forwarded` header), or from a web page (any `Origin` header, which stops DNS rebinding). These tokens are public knowledge, not secrets.
- `BRIDGE_TOKEN` is accepted from anywhere. If `BRIDGE_HOST` is not a loopback address, the bridge refuses to start unless `BRIDGE_TOKEN` is set to a random value of 32 or more characters.

Don't expose the bridge to the internet. Anyone holding the token can spend your subscription. Web fetches may be made from this machine, so a remote caller allowed the web tools could reach addresses on your local network.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `BRIDGE_HOST` | `127.0.0.1` | Address to listen on |
| `BRIDGE_PORTS` | `7788` | Comma-separated ports, all served by one bridge |
| `BRIDGE_PROVIDERS` | `anthropic,openai` | Providers to enable |
| `BRIDGE_DEFAULT_PROVIDER` | the first enabled | Used for models without a `provider/` prefix |
| `BRIDGE_TOKEN` | none | Token accepted from anywhere |
| `BRIDGE_LOCAL_TOKENS` | none | Extra comma-separated tokens accepted locally |
| `BRIDGE_CONCURRENCY` | `4` | Calls at once, per provider (1 to 16) |
| `BRIDGE_TIMEOUT_MS` | `1200000` | Per call (20 minutes) |
| `CLAUDE_BIN`, `CODEX_BIN`, `GEMINI_BIN` | found on `PATH` or in the global npm folder | The CLI to run. A `.js` path runs with this Node. |

Every call writes one JSON line to stdout with the provider, model, project, purpose, duration, cost and answer length. Prompts and answers are never logged.

## Develop

```bash
npm ci
npm run typecheck      # tsc, strict
npm test               # unit and HTTP tests, no CLI needed
BRIDGE_LIVE_PROVIDERS=anthropic,openai npm run test:live
```

The live tests use the real CLIs and your subscription. For each provider, they ask for a plain answer and a structured one. They also plant a secret in a temporary file and ask the model to read it with any tool it has; the test fails if the secret comes back.

## License

Apache-2.0

---

[Guide and overview](https://cipherox.com/open-source/aibridge/) · [Support our open-source work](https://cipherox.com/support/) · Made by [Cipherox](https://cipherox.com/)
