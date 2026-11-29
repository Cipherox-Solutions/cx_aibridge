# A call through the bridge

## Problem
Apps and containers on a developer's machine need real model calls. The developer is already signed in to Claude Code, Codex or Gemini CLI, so API keys should not be needed. The CLIs are agents, though, and a call must never let a prompt reach the machine.

## Choice
One local HTTP server with one adapter per CLI. It speaks the OpenAI Chat Completions shape so that any SDK works (D-0001). Every tool that touches the machine is switched off per CLI, and a live canary test proves it (D-0002).

## Flow

```mermaid
sequenceDiagram
  participant App
  participant Bridge
  participant Queue as Provider queue
  participant CLI as claude / codex / gemini
  App->>Bridge: POST /v1/chat/completions (model "openai/gpt-5.5")
  Bridge->>Bridge: check token (local tokens only from private networks, never with an Origin header)
  Bridge->>Bridge: parse, route provider/model, refuse what the CLI cannot honour (400)
  Bridge->>Queue: wait for a slot (BRIDGE_CONCURRENCY per provider)
  Queue->>CLI: spawn in an empty temp folder, tools off, system prompt by file, prompt by stdin
  CLI-->>Bridge: JSON / JSONL output
  Bridge->>Bridge: parse answer and usage, or a typed error (503 signed out, 502/504 retryable)
  Bridge-->>App: chat.completion (or SSE chunks + [DONE])
  Bridge->>Bridge: one log line, temp folder removed
```

If the app hangs up, the bridge kills the CLI. A streamed call sends `: ping` every 15 seconds while it waits. `/v1/complete` sends a space instead.
