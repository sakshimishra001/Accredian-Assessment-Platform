import { Redis } from "@upstash/redis";
import { REDIS_CHANNEL_PATTERN, type RedisClient, type RedisSubscription } from "./types";

/*
 * Upstash Redis over its REST API (REDIS_DRIVER=upstash), with @upstash/redis 1.41.0. HTTP only:
 * no connection to open or close, so nothing to manage across serverless invocations. Creating the
 * client sends nothing; the first request is made by the first command.
 *
 * Settings (option names from the installed package's types):
 * - automaticDeserialization: false — values come back as the strings that were stored (RedisClient
 *   contract), never JSON-parsed by the SDK;
 * - enableTelemetry: false — the SDK doesn't send platform/runtime information to Upstash;
 * - enableAutoPipelining: false — 1.41 batches concurrent commands into one /pipeline request by
 *   default; off, each command is its own request with its own timeout and error. Where batching
 *   matters (later tasks), an explicit pipeline makes it visible;
 * - signal: a fresh AbortSignal.timeout per request, so a slow request fails after `timeoutMs`;
 * - retry: at most one retry, after 50 ms — callers decide what a failure means (later tasks).
 *
 * Pub/sub (Task 3.1d): PUBLISH is an ordinary command. SUBSCRIBE over REST is one long-lived HTTP
 * request answered as an event stream ("data: subscribe,<channel>,<n>" to confirm, then
 * "data: message,<channel>,<payload>" per message) — the format @upstash/redis 1.41.0 itself uses
 * (its Subscriber class). That class is NOT used: when its stream ends or breaks it neither reports
 * it nor reconnects (it only logs), so a subscription could die silently. Here the same request is
 * made directly so the caller learns when it ends (`ended`), and establishing it is bounded by
 * `subscribeTimeoutMs` (confirmation included). Reconnecting is the caller's job (realtime/redis-transport.ts).
 */

/** How long establishing a subscription may take, confirmation included. */
export const UPSTASH_SUBSCRIBE_TIMEOUT_MS = 2_000;
/** The SDK's own limit for one unfinished line of the event stream. */
const MAX_LINE_BUFFER = 1024 * 1024;

/** A subscription couldn't be established; never carries the URL or token. */
export class RedisSubscribeError extends Error {
  constructor(reason: string) {
    super(`Redis subscription failed: ${reason}`);
    this.name = "RedisSubscribeError";
  }
}

export function createUpstashRedis(config: { url: string; token: string; timeoutMs: number; subscribeTimeoutMs?: number }): RedisClient {
  const redis = new Redis({
    url: config.url,
    token: config.token,
    automaticDeserialization: false,
    enableTelemetry: false,
    enableAutoPipelining: false,
    signal: () => AbortSignal.timeout(config.timeoutMs),
    retry: { retries: 1, backoff: () => 50 },
  });

  /** Values are stored as strings; a non-string reply (never expected) is treated as missing. */
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

  return {
    async get(key) {
      return str(await redis.get<string>(key));
    },
    async set(key, value, opts = {}) {
      const { pxMs, nx } = opts;
      const reply =
        pxMs !== undefined ? (nx ? await redis.set(key, value, { px: pxMs, nx: true }) : await redis.set(key, value, { px: pxMs })) : nx ? await redis.set(key, value, { nx: true }) : await redis.set(key, value);
      return reply === "OK";
    },
    async setReturningPrevious(key, value, opts = {}) {
      const reply = opts.pxMs !== undefined ? await redis.set<string>(key, value, { px: opts.pxMs, get: true }) : await redis.set<string>(key, value, { get: true });
      return str(reply);
    },
    async del(...keys) {
      return keys.length ? redis.del(...keys) : 0;
    },
    async incr(key) {
      return redis.incr(key);
    },
    async pexpire(key, ms, mode) {
      return (mode ? await redis.pexpire(key, ms, mode) : await redis.pexpire(key, ms)) === 1;
    },
    async pttl(key) {
      return redis.pttl(key);
    },
    async mget(keys) {
      if (keys.length === 0) return [];
      const values = await redis.mget<(string | null)[]>(...keys);
      return values.map(str);
    },
    async ping() {
      return redis.ping();
    },
    async publish(channel, message) {
      return redis.publish(channel, message);
    },
    subscribe: (channel, onMessage) => subscribeOverRest(config, channel, onMessage),
  };
}

async function subscribeOverRest(
  config: { url: string; token: string; subscribeTimeoutMs?: number },
  channel: string,
  onMessage: (message: string) => void,
): Promise<RedisSubscription> {
  if (!REDIS_CHANNEL_PATTERN.test(channel)) throw new RedisSubscribeError("invalid channel name");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new RedisSubscribeError("timed out")), config.subscribeTimeoutMs ?? UPSTASH_SUBSCRIBE_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();

  let response: Response;
  try {
    response = await fetch(`${config.url.replace(/\/+$/, "")}/subscribe/${channel}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json", Accept: "text/event-stream", "Cache-Control": "no-cache" },
      body: "[]",
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw err instanceof RedisSubscribeError ? err : new RedisSubscribeError(err instanceof Error ? err.name : "network error");
  }
  if (!response.ok || !response.body) {
    clearTimeout(timer);
    controller.abort();
    throw new RedisSubscribeError(`HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  let confirm: () => void = () => {};
  let refuse: (err: Error) => void = () => {};
  const confirmed = new Promise<void>((resolve, reject) => {
    confirm = resolve;
    refuse = reject;
  });
  const ended = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        if (buffer.length > MAX_LINE_BUFFER) break;
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          // "<type>,<channel>,<payload>": the payload may itself contain commas.
          const data = line.slice(6);
          const first = data.indexOf(",");
          const second = data.indexOf(",", first + 1);
          if (first < 0 || second < 0) continue;
          const type = data.slice(0, first);
          if (data.slice(first + 1, second) !== channel) continue;
          if (type === "subscribe") confirm();
          else if (type === "message") {
            try {
              onMessage(data.slice(second + 1));
            } catch {
              // A failing handler never ends the subscription.
            }
          }
        }
      }
    } catch {
      // Aborted (close / timeout) or the connection broke: the subscription has ended either way.
    } finally {
      clearTimeout(timer);
      refuse(new RedisSubscribeError("ended before it was confirmed"));
      reader.cancel().catch(() => {});
    }
  })();

  try {
    await confirmed;
  } catch (err) {
    controller.abort();
    throw err;
  }
  clearTimeout(timer);
  return { ended, close: () => controller.abort() };
}
