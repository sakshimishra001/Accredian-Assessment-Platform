import { REDIS_CHANNEL_PATTERN, type ExpireMode, type RedisClient, type RedisSubscription } from "./types";

/*
 * In-memory Redis (REDIS_DRIVER=memory, the default): local development and tests, with no
 * credentials. Per process — like the existing in-memory stores — so it is never shared between
 * server instances. It follows Redis semantics for the commands in RedisClient (expiry in
 * milliseconds, NX, SET … GET, PEXPIRE modes, PTTL's -1 / -2), so code written against it behaves
 * the same on Upstash. Bounded: beyond `maxKeys` the least recently written keys are dropped.
 */

/** Redis's reply when INCR meets a value that isn't an integer. */
export class RedisCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisCommandError";
  }
}

type Entry = { value: string; expiresAt: number | null };

export function createMemoryRedis(opts: { clock?: () => number; maxKeys?: number } = {}) {
  const clock = opts.clock ?? Date.now;
  const maxKeys = opts.maxKeys ?? 100_000;
  const entries = new Map<string, Entry>();
  /** Pub/sub: in-process only (like everything in this driver), subscribers per channel. */
  const channels = new Map<string, Set<(message: string) => void>>();

  /** The live entry, dropping it if expired. */
  function live(key: string): Entry | undefined {
    const e = entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt !== null && e.expiresAt <= clock()) {
      entries.delete(key);
      return undefined;
    }
    return e;
  }

  function write(key: string, entry: Entry) {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxKeys) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  const expiryFrom = (pxMs: number | undefined) => (pxMs === undefined ? null : clock() + pxMs);

  const client = {
    async get(key: string) {
      return live(key)?.value ?? null;
    },
    async set(key: string, value: string, o: { pxMs?: number; nx?: boolean } = {}) {
      if (o.nx && live(key)) return false;
      write(key, { value, expiresAt: expiryFrom(o.pxMs) });
      return true;
    },
    async setReturningPrevious(key: string, value: string, o: { pxMs?: number } = {}) {
      const previous = live(key)?.value ?? null;
      write(key, { value, expiresAt: expiryFrom(o.pxMs) });
      return previous;
    },
    async del(...keys: string[]) {
      let n = 0;
      for (const k of keys) if (live(k) && entries.delete(k)) n++;
      return n;
    },
    async incr(key: string) {
      const e = live(key);
      const current = e ? e.value : "0";
      if (!/^-?\d+$/.test(current)) throw new RedisCommandError("ERR value is not an integer or out of range");
      const next = Number(current) + 1;
      // INCR keeps an existing expiry.
      write(key, { value: String(next), expiresAt: e ? e.expiresAt : null });
      return next;
    },
    async pexpire(key: string, ms: number, mode?: ExpireMode) {
      const e = live(key);
      if (!e) return false;
      const at = clock() + ms;
      const has = e.expiresAt !== null;
      if (mode === "NX" && has) return false;
      if (mode === "XX" && !has) return false;
      // GT / LT: a key without an expiry counts as an infinite TTL.
      if (mode === "GT" && (!has || at <= (e.expiresAt ?? 0))) return false;
      if (mode === "LT" && has && at >= (e.expiresAt ?? 0)) return false;
      if (ms <= 0) {
        entries.delete(key);
        return true;
      }
      e.expiresAt = at;
      return true;
    },
    async pttl(key: string) {
      const e = live(key);
      if (!e) return -2;
      return e.expiresAt === null ? -1 : e.expiresAt - clock();
    },
    async mget(keys: readonly string[]) {
      return keys.map((k) => live(k)?.value ?? null);
    },
    async ping() {
      return "PONG";
    },
    async publish(channel: string, message: string) {
      const subs = channels.get(channel);
      if (!subs) return 0;
      // Delivered asynchronously, as over a network: never inside the publisher's call.
      for (const deliver of [...subs]) queueMicrotask(() => deliver(message));
      return subs.size;
    },
    async subscribe(channel: string, onMessage: (message: string) => void): Promise<RedisSubscription> {
      if (!REDIS_CHANNEL_PATTERN.test(channel)) throw new RedisCommandError("ERR invalid channel name");
      let set = channels.get(channel);
      if (!set) channels.set(channel, (set = new Set()));
      let open = true;
      const deliver = (m: string) => {
        if (open) onMessage(m);
      };
      set.add(deliver);
      let markEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => (markEnded = resolve));
      return {
        ended,
        close() {
          if (!open) return;
          open = false;
          const current = channels.get(channel);
          current?.delete(deliver);
          if (current?.size === 0) channels.delete(channel);
          markEnded();
        },
      };
    },
    /** Keys currently held, expired ones included until read (tests and diagnostics). */
    size: () => entries.size,
    /** Forget everything (tests). */
    clear: () => entries.clear(),
  };
  return client satisfies RedisClient;
}

export type MemoryRedis = ReturnType<typeof createMemoryRedis>;
