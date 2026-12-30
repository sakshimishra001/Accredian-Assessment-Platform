/*
 * The Redis commands the application may use, independent of the provider (Upstash REST in
 * deployments, an in-memory implementation locally and in tests). Values are strings: callers
 * serialize (JSON) themselves, so every implementation behaves the same.
 *
 * Redis is ephemeral infrastructure, never the system of record — MySQL is. Only presence,
 * realtime fan-out, rate limiting and derived caches may live here (docs/implementation/redis/).
 * This interface is the foundation only: those features are built on it in later tasks.
 */

/** PEXPIRE modes (Redis 7): only if no expiry / only if one exists / only if greater / only if less. */
export type ExpireMode = "NX" | "XX" | "GT" | "LT";

export interface RedisClient {
  /** The value, or null when the key is missing (or expired). */
  get(key: string): Promise<string | null>;
  /**
   * SET, optionally with an expiry in milliseconds (PX) and only if the key doesn't exist (NX).
   * Resolves to whether the value was written (false only when `nx` and the key existed).
   */
  set(key: string, value: string, opts?: { pxMs?: number; nx?: boolean }): Promise<boolean>;
  /** SET … GET: write the value (optionally with PX) and resolve to the previous value, or null. */
  setReturningPrevious(key: string, value: string, opts?: { pxMs?: number }): Promise<string | null>;
  /** DEL: resolves to how many of the keys existed. */
  del(...keys: string[]): Promise<number>;
  /** INCR: the value after incrementing (a missing key counts from 0). */
  incr(key: string): Promise<number>;
  /** PEXPIRE: resolves to whether the expiry was set (false: no such key, or `mode` refused it). */
  pexpire(key: string, ms: number, mode?: ExpireMode): Promise<boolean>;
  /** PTTL: milliseconds left; -1 when the key has no expiry, -2 when it doesn't exist. */
  pttl(key: string): Promise<number>;
  /** MGET: values in the order of `keys` (null for missing keys). */
  mget(keys: readonly string[]): Promise<(string | null)[]>;
  /** PING: "PONG" when the server answers. */
  ping(): Promise<string>;
  /** PUBLISH: resolves to how many subscriptions (across all servers) received the message. */
  publish(channel: string, message: string): Promise<number>;
  /**
   * SUBSCRIBE to one channel: a long-lived subscription. Resolves once the server has confirmed it
   * (rejects if it can't be established); then `onMessage` gets each message published on the
   * channel. Pub/sub keeps no history: messages published while not subscribed are never delivered.
   * A subscription can end at any time (closed, server or network) — `ended` settles then, whatever
   * the reason; callers must treat that as "messages may have been missed".
   */
  subscribe(channel: string, onMessage: (message: string) => void): Promise<RedisSubscription>;
}

export interface RedisSubscription {
  /** Settles (never rejects) when the subscription has ended, for any reason. */
  ended: Promise<void>;
  /** End it (idempotent). */
  close(): void;
}

/** Channel names: letters, digits, ':', '_', '-' (they are part of the subscription URL on Upstash). */
export const REDIS_CHANNEL_PATTERN = /^[A-Za-z0-9:_-]{1,200}$/;

export type RedisDriver = "memory" | "upstash";

/** A validated Redis configuration (see env.ts and docs/implementation/redis/REDIS_FOUNDATION.md). */
export type RedisConfig =
  | { driver: "memory"; keyPrefix: string | null }
  | { driver: "upstash"; keyPrefix: string | null; url: string; token: string; timeoutMs: number };
