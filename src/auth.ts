// Who may call. Well-known local tokens work only from this machine and its containers;
// from anywhere else only BRIDGE_TOKEN does, and it must be long and random.
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

export const MIN_EXPOSED_TOKEN = 32;
export const DEFAULT_LOCAL_TOKEN = 'local-bridge-token';

const PRIVATE = new BlockList();
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  const address = ip.replace(/^::ffff:/i, '');
  const family = isIP(address);
  return family !== 0 && PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export const isLoopbackHost = (host: string): boolean => host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

// True when the call came through a tunnel or proxy, from a web page, or from outside the private network.
// A page that rebinds its domain to 127.0.0.1 has a local address; its Origin header gives it away.
export function fromOutside(request: IncomingMessage): boolean {
  const headers = request.headers;
  if (headers.origin !== undefined) return true;
  if (headers['x-forwarded-for'] || headers['x-forwarded-host'] || headers.forwarded) return true;
  return !isPrivateAddress(request.socket.remoteAddress ?? '');
}

const sameSecret = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export interface AuthConfig {
  // BRIDGE_TOKEN: accepted from anywhere. Empty means none is set.
  token: string;
  // BRIDGE_LOCAL_TOKENS plus the default: accepted from this machine and private networks only.
  localTokens: readonly string[];
}

export function authorized(header: string | undefined, outside: boolean, config: AuthConfig): boolean {
  const presented = String(header ?? '').replace(/^Bearer\s+/i, '');
  if (!presented) return false;
  if (config.token && sameSecret(presented, config.token)) return true;
  return !outside && config.localTokens.some((token) => sameSecret(presented, token));
}

export function localTokensFrom(list: string | undefined): string[] {
  const extra = (list ?? '').split(',').map((token) => token.trim()).filter(Boolean);
  return [DEFAULT_LOCAL_TOKEN, ...extra];
}
