/**
 * A fake Redis for unit tests only (never imported by application code): the in-memory driver's
 * Redis semantics, with a controllable clock, a log of the commands issued, and injectable
 * failures — to test how code behaves when Redis is slow or down, without credentials or network.
 */
import { createMemoryRedis } from "@/server/redis/memory";
import type { RedisClient } from "@/server/redis/types";

export type FakeRedisCommand = keyof RedisClient;

export function createFakeRedis(opts: { now?: number } = {}) {
  let now = opts.now ?? 1_000_000;
  const store = createMemoryRedis({ clock: () => now });
  const calls: { command: FakeRedisCommand; args: unknown[] }[] = [];
  /** Errors to throw, in order, for the next commands (any command, or only `command`). */
  const failures: { command?: FakeRedisCommand; error: Error }[] = [];

  async function run<T>(command: FakeRedisCommand, args: unknown[], op: () => Promise<T>): Promise<T> {
    calls.push({ command, args });
    const i = failures.findIndex((f) => !f.command || f.command === command);
    if (i >= 0) throw failures.splice(i, 1)[0].error;
    return op();
  }

  const client: RedisClient = {
    get: (key) => run("get", [key], () => store.get(key)),
    set: (key, value, o) => run("set", [key, value, o], () => store.set(key, value, o)),
    setReturningPrevious: (key, value, o) => run("setReturningPrevious", [key, value, o], () => store.setReturningPrevious(key, value, o)),
    del: (...keys) => run("del", keys, () => store.del(...keys)),
    incr: (key) => run("incr", [key], () => store.incr(key)),
    pexpire: (key, ms, mode) => run("pexpire", [key, ms, mode], () => store.pexpire(key, ms, mode)),
    pttl: (key) => run("pttl", [key], () => store.pttl(key)),
    mget: (keys) => run("mget", [keys], () => store.mget(keys)),
    ping: () => run("ping", [], () => store.ping()),
    publish: (channel, message) => run("publish", [channel, message], () => store.publish(channel, message)),
    subscribe: (channel, onMessage) => run("subscribe", [channel], () => store.subscribe(channel, onMessage)),
  };

  return {
    client,
    /** Every command issued, in order (arguments as passed). */
    calls,
    /** The next matching command fails with `error` (once). */
    failNext(error: Error = new Error("fake redis: unavailable"), command?: FakeRedisCommand) {
      failures.push({ command, error });
    },
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
    reset() {
      store.clear();
      calls.length = 0;
      failures.length = 0;
    },
  };
}
