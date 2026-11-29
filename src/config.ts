// Reads the bridge's settings from the environment. A bad value stops the start with a clear message.
import { localTokensFrom, type AuthConfig } from './auth.ts';
import { PROVIDER_IDS, type ProviderId } from './providers/types.ts';

export interface BridgeConfig {
  host: string;
  ports: number[];
  auth: AuthConfig;
  providers: ProviderId[];
  defaultProvider: ProviderId;
  // Per provider: each CLI is its own account with its own limits.
  concurrency: number;
  timeoutMs: number;
}

function integer(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  return value;
}

function providerId(name: string, raw: string): ProviderId {
  if (!(PROVIDER_IDS as readonly string[]).includes(raw)) throw new Error(`${name}: "${raw}" is not a provider (${PROVIDER_IDS.join(', ')})`);
  return raw as ProviderId;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const ports = (env.BRIDGE_PORTS || '7788').split(',').map((port) => integer('BRIDGE_PORTS', port.trim(), 0, 1, 65535));
  const providers = [...new Set((env.BRIDGE_PROVIDERS || 'anthropic,openai').split(',').map((id) => providerId('BRIDGE_PROVIDERS', id.trim())))];
  const defaultProvider = providerId('BRIDGE_DEFAULT_PROVIDER', env.BRIDGE_DEFAULT_PROVIDER || providers[0] || 'anthropic');
  if (!providers.includes(defaultProvider)) throw new Error(`BRIDGE_DEFAULT_PROVIDER "${defaultProvider}" is not in BRIDGE_PROVIDERS (${providers.join(', ')})`);
  return {
    host: env.BRIDGE_HOST || '127.0.0.1',
    ports,
    auth: { token: env.BRIDGE_TOKEN ?? '', localTokens: localTokensFrom(env.BRIDGE_LOCAL_TOKENS) },
    providers,
    defaultProvider,
    concurrency: integer('BRIDGE_CONCURRENCY', env.BRIDGE_CONCURRENCY, 4, 1, 16),
    timeoutMs: integer('BRIDGE_TIMEOUT_MS', env.BRIDGE_TIMEOUT_MS, 20 * 60_000, 1_000, 6 * 60 * 60_000),
  };
}
