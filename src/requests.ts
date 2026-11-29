// Turns the two accepted request shapes, the bridge's own /v1/complete and OpenAI's
// /v1/chat/completions, into one provider call. Anything the bridge cannot honour is refused, not ignored.
import { BadRequest, type Router } from './routing.ts';
import { EFFORTS, type CompletionRequest, type Effort, type JsonSchema, type Provider } from './providers/types.ts';

export interface Call {
  provider: Provider;
  request: CompletionRequest;
  project: string;
  purpose: string;
}

export interface ChatCall extends Call {
  // The model name echoed back, as the caller wrote it.
  model: string;
  stream: boolean;
  includeUsage: boolean;
}

export interface Message {
  role: 'user' | 'assistant';
  content: string;
}

type Body = Record<string, unknown>;

const isObject = (value: unknown): value is Body => typeof value === 'object' && value !== null && !Array.isArray(value);

// Tool names /v1/complete accepts; each provider maps them to its own web tools.
export const WEB_TOOLS = ['WebSearch', 'WebFetch'] as const;

// A CLI call keeps no conversation, so earlier turns are folded into one prompt.
export function toPrompt(messages: readonly Message[]): string {
  const [only] = messages;
  if (messages.length === 1 && only && only.role === 'user') return only.content;
  const turns = messages.map((message) => `<${message.role}>\n${message.content}\n</${message.role}>`).join('\n\n');
  return `This is the conversation so far. Reply as the assistant to the last user message, following your system prompt exactly.\n\n${turns}`;
}

function parseEffort(value: unknown, field: string): Effort | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && (EFFORTS as readonly string[]).includes(value)) return value as Effort;
  throw new BadRequest(`${field} must be ${EFFORTS.join(', ')}`);
}

function parseSchema(value: unknown, field: string): JsonSchema | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new BadRequest(`${field} must be a JSON Schema object`);
  return value;
}

function checkSupported(provider: Provider, request: CompletionRequest): void {
  if (request.schema && !provider.supports.schema) throw new BadRequest(`the ${provider.id} provider does not support structured output`);
  if (request.effort && !provider.supports.effort) throw new BadRequest(`the ${provider.id} provider does not support effort`);
  if (request.webTools && !provider.supports.webTools) throw new BadRequest(`the ${provider.id} provider does not support web tools`);
}

const label = (value: unknown, fallback: string, max: number): string => String(value ?? fallback).slice(0, max);

export function parseCompleteBody(body: unknown, router: Router): Call {
  if (!isObject(body)) throw new BadRequest('body must be a JSON object');
  const system = typeof body.system === 'string' ? body.system : '';
  let prompt: string;
  if (typeof body.prompt === 'string' && body.prompt) prompt = body.prompt;
  else if (Array.isArray(body.messages) && body.messages.length) {
    const messages = body.messages as unknown[];
    if (!messages.every((m): m is Message => isObject(m) && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')) {
      throw new BadRequest('each message needs a role ( user | assistant ) and a content string');
    }
    prompt = toPrompt(messages);
  } else throw new BadRequest('send "prompt" or "messages"');
  const tools = body.tools;
  if (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => (WEB_TOOLS as readonly unknown[]).includes(t)))) {
    throw new BadRequest(`tools may only name ${WEB_TOOLS.join(', ')}`);
  }
  const { provider, model } = router.route(body.model, body.provider);
  const request: CompletionRequest = { system, prompt, webTools: Array.isArray(tools) && tools.length > 0 };
  if (model) request.model = model;
  const effort = parseEffort(body.effort, 'effort');
  if (effort) request.effort = effort;
  const schema = parseSchema(body.schema, 'schema');
  if (schema) request.schema = schema;
  checkSupported(provider, request);
  return { provider, request, project: label(body.project, '', 40), purpose: label(body.purpose, 'general', 80) };
}

// OpenAI content is a string or a list of parts; only text parts can reach a CLI.
function textContent(content: unknown, index: number): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (isObject(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
        throw new BadRequest(`messages[${index}]: only text content parts are supported`);
      })
      .join('\n');
  }
  throw new BadRequest(`messages[${index}].content must be a string or a list of text parts`);
}

// Fields that change what the answer is, and that a CLI cannot honour. Sampling knobs
// (temperature, top_p, max_tokens, stop, seed, ...) are accepted and ignored; the README lists them.
function refuseUnsupported(body: Body): void {
  if ((Array.isArray(body.tools) && body.tools.length) || body.functions !== undefined) throw new BadRequest('function calling is not supported: the bridge returns text or structured output only');
  if (body.n !== undefined && body.n !== 1) throw new BadRequest('n must be 1');
  if (body.logprobs === true) throw new BadRequest('logprobs are not supported');
  if (body.audio !== undefined || (Array.isArray(body.modalities) && body.modalities.some((m) => m !== 'text'))) throw new BadRequest('only text output is supported');
}

const OPENAI_EFFORT: Record<string, Effort> = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' };

export function parseChatBody(body: unknown, router: Router): ChatCall {
  if (!isObject(body)) throw new BadRequest('body must be a JSON object');
  refuseUnsupported(body);
  if (!Array.isArray(body.messages) || !body.messages.length) throw new BadRequest('messages must be a non-empty list');

  const systemParts: string[] = [];
  const turns: Message[] = [];
  (body.messages as unknown[]).forEach((message, index) => {
    if (!isObject(message)) throw new BadRequest(`messages[${index}] must be an object`);
    const content = textContent(message.content, index);
    if (message.role === 'system' || message.role === 'developer') systemParts.push(content);
    else if (message.role === 'user' || message.role === 'assistant') turns.push({ role: message.role, content });
    else throw new BadRequest(`messages[${index}].role must be system, developer, user or assistant`);
  });
  if (!turns.length) throw new BadRequest('messages need at least one user message');

  const { provider, model } = router.route(body.model, undefined);
  const request: CompletionRequest = { system: systemParts.join('\n\n'), prompt: toPrompt(turns), webTools: body.web_search_options !== undefined };
  if (model) request.model = model;
  if (body.reasoning_effort !== undefined) {
    const effort = typeof body.reasoning_effort === 'string' ? OPENAI_EFFORT[body.reasoning_effort] : undefined;
    if (!effort) throw new BadRequest(`reasoning_effort must be ${Object.keys(OPENAI_EFFORT).join(', ')}`);
    request.effort = effort;
  }
  const format = body.response_format;
  if (format !== undefined) {
    if (!isObject(format)) throw new BadRequest('response_format must be an object');
    if (format.type === 'json_schema') {
      const wrapper = format.json_schema;
      if (!isObject(wrapper)) throw new BadRequest('response_format.json_schema must be an object');
      const schema = parseSchema(wrapper.schema, 'response_format.json_schema.schema');
      if (!schema) throw new BadRequest('response_format.json_schema.schema is required');
      request.schema = schema;
    } else if (format.type !== 'text') throw new BadRequest('response_format.type must be text or json_schema');
  }
  checkSupported(provider, request);
  const streamOptions = isObject(body.stream_options) ? body.stream_options : {};
  return {
    provider,
    request,
    model: typeof body.model === 'string' && body.model ? body.model : `${provider.id}/default`,
    stream: body.stream === true,
    includeUsage: streamOptions.include_usage === true,
    project: label(body.project, '', 40),
    purpose: label(body.purpose, 'chat', 80),
  };
}
