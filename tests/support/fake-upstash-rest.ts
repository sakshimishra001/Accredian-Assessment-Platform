/**
 * A fake Upstash REST endpoint for unit tests: answers like Upstash (POST <url>, JSON body
 * ["cmd", ...args], reply {"result": …} or {"error": …}) from an in-memory store, so the REAL
 * @upstash/redis client can be tested without an account, credentials or network. The wire format
 * was captured from @upstash/redis 1.41.0 itself (Task 3.1b). Install it with `vi.stubGlobal("fetch",
 * rest.fetchStub)`.
 *
 * Pub/sub (Task 3.1d): POST <url>/subscribe/<channel> answers with an event stream, as the SDK's
 * Subscriber expects ("data: subscribe,<channel>,<n>" then "data: message,<channel>,<payload>"), and
 * PUBLISH delivers to every open stream of the channel. Tests can end (server closed) or break
 * (network error) open subscriptions, or make the next ones fail, hang or never confirm.
 */
import { vi } from "vitest";
import { createMemoryRedis } from "@/server/redis/memory";
import { createUpstashRedis } from "@/server/redis/upstash";

export const FAKE_UPSTASH_URL = "https://eu1-test-db.upstash.io";
export const FAKE_UPSTASH_TOKEN = "AbCdEfSecretToken123";

export type FakeRestRequest = { url: string; auth: string | null; body: unknown[]; headers: Record<string, string>; method: string };

type FakeSubscription = { channel: string; controller: ReadableStreamDefaultController<Uint8Array> | null; open: boolean };
type SubscribeFailure = "http500" | "hang" | "unconfirmed";

export function fakeUpstashRest(clock: () => number) {
  const store = createMemoryRedis({ clock });
  const requests: FakeRestRequest[] = [];
  /** The next request fails this way (once): HTTP 500, or never answers (only the timeout ends it). */
  const fail = { next: null as null | "http500" | "hang", always: null as null | "http500" | "hang" };
  /** Subscription requests: fail with HTTP 500, never answer, or answer but never confirm. */
  const subscribeFail = { next: null as null | SubscribeFailure, always: null as null | SubscribeFailure };
  const subscriptions: FakeSubscription[] = [];
  const encoder = new TextEncoder();
  const send = (sub: FakeSubscription, line: string) => {
    if (!sub.open || !sub.controller) return;
    try {
      sub.controller.enqueue(encoder.encode(line));
    } catch {
      sub.open = false;
    }
  };
  const live = (channel?: string) => subscriptions.filter((s) => s.open && (channel === undefined || s.channel === channel));

  function subscribe(channel: string, signal: AbortSignal | null | undefined): Response | Promise<Response> {
    const mode = subscribeFail.next ?? subscribeFail.always;
    subscribeFail.next = null;
    if (mode === "http500") return new Response(JSON.stringify({ error: "ERR internal" }), { status: 500 });
    if (mode === "hang") return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    const sub: FakeSubscription = { channel, controller: null, open: true };
    subscriptions.push(sub);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        sub.controller = controller;
        if (mode !== "unconfirmed") send(sub, `data: subscribe,${channel},${live(channel).length}\n\n`);
      },
      cancel() {
        sub.open = false;
      },
    });
    signal?.addEventListener("abort", () => {
      if (!sub.open) return;
      sub.open = false;
      try {
        sub.controller?.error(signal.reason);
      } catch {
        // already closed
      }
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  }

  async function exec(cmd: unknown[]): Promise<unknown> {
    const [name, ...args] = cmd as [string, ...(string | number)[]];
    const s = (i: number) => String(args[i]);
    switch (name) {
      case "get":
        return store.get(s(0));
      case "set": {
        const flags = args.slice(2).map((a) => String(a).toLowerCase());
        const pxAt = flags.indexOf("px");
        const pxMs = pxAt >= 0 ? Number(args[2 + pxAt + 1]) : undefined;
        if (flags.includes("get")) return store.setReturningPrevious(s(0), s(1), { pxMs });
        return (await store.set(s(0), s(1), { pxMs, nx: flags.includes("nx") })) ? "OK" : null;
      }
      case "del":
        return store.del(...args.map(String));
      case "incr":
        return store.incr(s(0));
      case "pexpire":
        return (await store.pexpire(s(0), Number(args[1]), args[2] ? (String(args[2]).toUpperCase() as "NX" | "XX" | "GT" | "LT") : undefined)) ? 1 : 0;
      case "pttl":
        return store.pttl(s(0));
      case "mget":
        return store.mget(args.map(String));
      case "ping":
        return "PONG";
      case "publish": {
        const targets = live(s(0));
        for (const t of targets) send(t, `data: message,${s(0)},${s(1)}\n\n`);
        return targets.length;
      }
      default:
        throw new Error(`fake upstash: unsupported command ${name}`);
    }
  }

  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers));
    const body = JSON.parse(String(init?.body)) as unknown[];
    requests.push({ url: String(input), auth: headers.authorization ?? null, body, headers, method: init?.method ?? "GET" });
    const subscribePath = /\/subscribe\/([^/]+)$/.exec(new URL(String(input)).pathname);
    if (subscribePath) return subscribe(subscribePath[1], init?.signal);
    const mode = fail.next ?? fail.always;
    fail.next = null;
    if (mode === "http500") return new Response(JSON.stringify({ error: "ERR internal" }), { status: 500 });
    if (mode === "hang") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    try {
      return Response.json({ result: await exec(body) });
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  });
  return {
    fetchStub,
    requests,
    fail,
    subscribeFail,
    store,
    /** Open subscription streams (of `channel`, or all). */
    openSubscriptions: (channel?: string) => live(channel).length,
    /** The server ends the open streams normally (e.g. its own connection limit). */
    endSubscriptions(channel?: string) {
      for (const s of live(channel)) {
        s.open = false;
        s.controller?.close();
      }
    },
    /** The connection breaks (network error mid-stream). */
    breakSubscriptions(channel?: string) {
      for (const s of live(channel)) {
        s.open = false;
        s.controller?.error(new TypeError("terminated"));
      }
    },
  };
}

/**
 * The real Upstash client wired to a fake REST endpoint (fetch stubbed globally; undo with
 * `vi.unstubAllGlobals()`), on a controllable clock shared with the fake server.
 */
export function upstashOverFakeRest(opts: { timeoutMs?: number; now?: number } = {}) {
  let now = opts.now ?? 1_000_000;
  const rest = fakeUpstashRest(() => now);
  vi.stubGlobal("fetch", rest.fetchStub);
  const client = createUpstashRedis({ url: FAKE_UPSTASH_URL, token: FAKE_UPSTASH_TOKEN, timeoutMs: opts.timeoutMs ?? 500 });
  return {
    client,
    rest,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (t: number) => {
      now = t;
    },
  };
}
