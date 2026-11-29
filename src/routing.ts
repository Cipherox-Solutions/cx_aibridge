// Picks the provider for a call. Models are named the OpenRouter way, `provider/model`
// ("anthropic/sonnet", "openai/gpt-5.5", "google/gemini-2.5-pro"); a bare model goes to the default provider.
import { PROVIDER_IDS, type Provider, type ProviderId } from './providers/types.ts';

export class BadRequest extends Error {}

// Starts with a letter or digit, so a model name can never pass as a CLI flag.
const MODEL_NAME = /^[a-z0-9][a-z0-9._:\-[\]]*$/i;

const isProviderId = (value: string): value is ProviderId => (PROVIDER_IDS as readonly string[]).includes(value);

export interface Route {
  provider: Provider;
  // undefined means the CLI's own default model.
  model: string | undefined;
}

export class Router {
  readonly providers: ReadonlyMap<ProviderId, Provider>;
  readonly defaultProvider: ProviderId;

  constructor(providers: readonly Provider[], defaultProvider: ProviderId) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
    if (!this.providers.has(defaultProvider)) throw new Error(`default provider "${defaultProvider}" is not among the enabled ones (${[...this.providers.keys()].join(', ')})`);
    this.defaultProvider = defaultProvider;
  }

  route(model: unknown, provider: unknown): Route {
    if (model !== undefined && typeof model !== 'string') throw new BadRequest('model must be a string');
    if (provider !== undefined && (typeof provider !== 'string' || !isProviderId(provider))) throw new BadRequest(`provider must be one of ${PROVIDER_IDS.join(', ')}`);
    let providerId: ProviderId = provider ?? this.defaultProvider;
    let modelName = model || undefined;
    const slash = modelName?.indexOf('/') ?? -1;
    if (modelName && slash > 0) {
      const prefix = modelName.slice(0, slash);
      if (!isProviderId(prefix)) throw new BadRequest(`unknown provider "${prefix}" in model "${modelName}"; use ${PROVIDER_IDS.map((id) => `${id}/…`).join(', ')}`);
      if (provider !== undefined && provider !== prefix) throw new BadRequest(`provider "${provider}" contradicts model "${modelName}"`);
      providerId = prefix;
      modelName = modelName.slice(slash + 1) || undefined;
    }
    if (modelName === 'default') modelName = undefined;
    if (modelName !== undefined && !MODEL_NAME.test(modelName)) throw new BadRequest('model has characters a model name never has');
    const chosen = this.providers.get(providerId);
    if (!chosen) throw new BadRequest(`provider "${providerId}" is not enabled on this bridge (BRIDGE_PROVIDERS)`);
    return { provider: chosen, model: modelName };
  }

  // GET /v1/models: every listed model of every enabled provider, in `provider/model` form.
  modelIds(): string[] {
    return [...this.providers.values()].flatMap((provider) => provider.models.map((model) => `${provider.id}/${model}`));
  }
}
