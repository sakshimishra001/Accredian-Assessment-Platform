import type { RedisClient } from "./types";

/**
 * REDIS_KEY_PREFIX: 1–64 characters, letters, digits, ':', '_', '-', starting with a letter or digit
 * and not ending with ':' (the separator is added). E.g. "aap:staging" → keys "aap:staging:<key>".
 */
export const REDIS_KEY_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;

/**
 * Every key passed to `client` gets "<prefix>:" in front, so several environments (or apps) can
 * share one Redis database without seeing each other's keys. No prefix: the client unchanged.
 */
export function withKeyPrefix(client: RedisClient, prefix: string | null): RedisClient {
  if (!prefix) return client;
  const k = (key: string) => `${prefix}:${key}`;
  return {
    get: (key) => client.get(k(key)),
    set: (key, value, opts) => client.set(k(key), value, opts),
    setReturningPrevious: (key, value, opts) => client.setReturningPrevious(k(key), value, opts),
    del: (...keys) => client.del(...keys.map(k)),
    incr: (key) => client.incr(k(key)),
    pexpire: (key, ms, mode) => client.pexpire(k(key), ms, mode),
    pttl: (key) => client.pttl(k(key)),
    mget: (keys) => client.mget(keys.map(k)),
    ping: () => client.ping(),
    // Channels are names in the same database: prefixed the same way.
    publish: (channel, message) => client.publish(k(channel), message),
    subscribe: (channel, onMessage) => client.subscribe(k(channel), onMessage),
  };
}
