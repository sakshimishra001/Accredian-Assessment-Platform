// MOCKED test of the proposed Redis-Streams fan-out design (no real Redis available locally).
// The in-memory stream reproduces the Redis semantics the design relies on: monotonically increasing
// "<ms>-<seq>" IDs, XADD with approximate MAXLEN trimming, XRANGE (inclusive), XREVRANGE COUNT 1,
// and consumer groups (each entry delivered to ONE consumer of a group).
import { test } from "node:test";
import assert from "node:assert/strict";

class MockRedis {
  streams = new Map();
  groups = new Map();
  up = true;
  maxBytes = Infinity;
  bytes = 0;
  lastMs = 0;
  seq = 0;
  ensureUp() {
    if (!this.up) throw new Error("Redis unavailable");
  }
  xadd(key, fields, { maxlen } = {}) {
    this.ensureUp();
    const size = JSON.stringify(fields).length;
    if (this.bytes + size > this.maxBytes) throw new Error("OOM command not allowed when used memory > 'maxmemory'");
    const now = Date.now();
    if (now === this.lastMs) this.seq++;
    else {
      this.lastMs = now;
      this.seq = 0;
    }
    const id = `${now}-${this.seq}`;
    const s = this.streams.get(key) ?? [];
    s.push({ id, fields, size });
    this.bytes += size;
    if (maxlen && s.length > maxlen) {
      const removed = s.splice(0, s.length - maxlen);
      for (const r of removed) this.bytes -= r.size;
    }
    this.streams.set(key, s);
    return id;
  }
  xrange(key, start, end = "+", count = Infinity) {
    this.ensureUp();
    const s = this.streams.get(key) ?? [];
    return s.filter((e) => (start === "-" || cmp(e.id, start) >= 0) && (end === "+" || cmp(e.id, end) <= 0)).slice(0, count);
  }
  xrevrangeLast(key) {
    this.ensureUp();
    const s = this.streams.get(key) ?? [];
    return s.length ? s[s.length - 1].id : null;
  }
  firstId(key) {
    const s = this.streams.get(key) ?? [];
    return s.length ? s[0].id : null;
  }
  // Consumer group: shared cursor per group; each entry goes to exactly one consumer.
  xreadgroup(key, group, count = 100) {
    this.ensureUp();
    const s = this.streams.get(key) ?? [];
    const g = this.groups.get(group) ?? { last: "0-0" };
    const batch = s.filter((e) => cmp(e.id, g.last) > 0).slice(0, count);
    if (batch.length) g.last = batch[batch.length - 1].id;
    this.groups.set(group, g);
    return batch;
  }
}
const cmp = (a, b) => {
  const [am, as] = a.split("-").map(Number);
  const [bm, bs] = b.split("-").map(Number);
  return am - bm || as - bs;
};

// "PostgreSQL": source of truth. Events are appended here FIRST (after commit), then to Redis.
class Db {
  events = [];
  append(e) {
    this.events.push({ ...e, dbId: this.events.length + 1 });
    return this.events.length;
  }
}

// One Vercel instance: one poller per topic shared by all its SSE clients; per-instance cursor.
class Instance {
  constructor(name, redis, db) {
    Object.assign(this, { name, redis, db });
    this.cursors = new Map();
    this.clients = new Set();
    this.mode = "live";
  }
  connect(client, topic, lastEventId) {
    client.topic = topic;
    client.instance = this;
    this.clients.add(client);
    try {
      if (lastEventId) {
        const first = this.redis.firstId(topic);
        if (!first || cmp(lastEventId, first) < 0) client.resync("trimmed");
        else for (const e of this.redis.xrange(topic, lastEventId)) client.deliver(e);
      }
      if (!this.cursors.has(topic)) this.cursors.set(topic, this.redis.xrevrangeLast(topic) ?? "0-0");
      this.mode = "live";
    } catch {
      this.mode = "polling";
      client.resync("redis-down");
    }
  }
  disconnect(client) {
    this.clients.delete(client);
  }
  poll() {
    for (const [topic, cursor] of this.cursors) {
      const subs = [...this.clients].filter((c) => c.topic === topic);
      if (!subs.length) continue; // no clients → no commands
      let entries;
      try {
        entries = this.redis.xrange(topic, cursor).filter((e) => e.id !== cursor);
        this.mode = "live";
      } catch {
        this.mode = "polling";
        for (const c of subs) c.resync("redis-down");
        continue;
      }
      if (entries.length) this.cursors.set(topic, entries[entries.length - 1].id);
      for (const e of entries) for (const c of subs) c.deliver(e);
    }
  }
}

class Client {
  constructor(name) {
    this.name = name;
    this.seen = [];
    this.lastId = null;
    this.resyncs = [];
  }
  deliver(e) {
    if (this.lastId && cmp(e.id, this.lastId) <= 0) return; // duplicate / replayed → ignored
    this.lastId = e.id;
    this.seen.push(e.fields.dbId);
  }
  resync(reason) {
    this.resyncs.push(reason); // real client: re-read state from PostgreSQL (router.refresh / fetch)
  }
}

const publish = (db, redis, topic, type) => {
  const dbId = db.append({ topic, type }); // 1. PostgreSQL first
  try {
    redis.xadd(topic, { dbId, type }, { maxlen: 1000 }); // 2. then Redis (IDs only)
  } catch {
    /* event is safe in PostgreSQL; clients will resync */
  }
  return dbId;
};

test("MOCKED: every instance receives every event (broadcast via independent cursors)", () => {
  const redis = new MockRedis();
  const db = new Db();
  const T = "ev:default:assessment-1";
  const insts = [1, 2, 3].map((i) => new Instance(`i${i}`, redis, db));
  const clients = insts.map((inst, i) => {
    const c = new Client(`p${i}`);
    inst.connect(c, T);
    return c;
  });
  for (let k = 0; k < 5; k++) publish(db, redis, T, "PROCTORING_VIOLATION");
  insts.forEach((i) => i.poll());
  for (const c of clients) assert.deepEqual(c.seen, [1, 2, 3, 4, 5]);
});

test("MOCKED: one consumer group shared by instances would DROP events for most instances", () => {
  const redis = new MockRedis();
  const T = "ev:default:assessment-1";
  for (let k = 0; k < 6; k++) redis.xadd(T, { dbId: k + 1 });
  const got = [1, 2, 3].map(() => redis.xreadgroup(T, "sse-group", 2).map((e) => e.fields.dbId));
  // Each instance sees a disjoint subset → no instance sees all events.
  assert.ok(got.every((g) => g.length < 6));
  assert.equal(new Set(got.flat()).size, 6);
});

test("MOCKED: reconnect to a different instance replays from Last-Event-ID without duplicates", () => {
  const redis = new MockRedis();
  const db = new Db();
  const T = "ev:default:assessment-1";
  const a = new Instance("a", redis, db);
  const b = new Instance("b", redis, db);
  const c = new Client("proctor");
  a.connect(c, T);
  publish(db, redis, T, "X");
  publish(db, redis, T, "X");
  a.poll();
  a.disconnect(c); // SSE dropped (270 s lifetime, network, instance restart)
  publish(db, redis, T, "X");
  publish(db, redis, T, "X");
  b.connect(c, T, c.lastId); // replay from Redis
  b.poll();
  assert.deepEqual(c.seen, [1, 2, 3, 4]);
  assert.equal(c.resyncs.length, 0);
});

test("MOCKED: instance restart loses only its in-memory cursor; reconnecting clients replay", () => {
  const redis = new MockRedis();
  const db = new Db();
  const T = "ev:default:a";
  let inst = new Instance("v1", redis, db);
  const c = new Client("p");
  inst.connect(c, T);
  publish(db, redis, T, "X");
  inst.poll();
  inst = new Instance("v1-restarted", redis, db); // cursor gone
  publish(db, redis, T, "X");
  inst.connect(c, T, c.lastId);
  inst.poll();
  assert.deepEqual(c.seen, [1, 2]);
});

test("MOCKED: a cursor older than the trimmed stream forces a PostgreSQL resync", () => {
  const redis = new MockRedis();
  const db = new Db();
  const T = "ev:default:a";
  const inst = new Instance("v", redis, db);
  const c = new Client("p");
  inst.connect(c, T);
  publish(db, redis, T, "X");
  inst.poll();
  inst.disconnect(c);
  for (let k = 0; k < 1500; k++) publish(db, redis, T, "X"); // > MAXLEN 1000 → oldest trimmed
  const inst2 = new Instance("v2", redis, db);
  inst2.connect(c, T, c.lastId);
  assert.deepEqual(c.resyncs, ["trimmed"]);
  assert.equal(redis.streams.get(T).length, 1000);
});

test("MOCKED: Redis down → clients told to resync/poll; events still in PostgreSQL; recovery resumes", () => {
  const redis = new MockRedis();
  const db = new Db();
  const T = "ev:default:a";
  const inst = new Instance("v", redis, db);
  const c = new Client("p");
  inst.connect(c, T);
  redis.up = false;
  publish(db, redis, T, "X"); // XADD fails; PostgreSQL has it
  inst.poll();
  assert.equal(inst.mode, "polling");
  assert.ok(c.resyncs.includes("redis-down"));
  assert.equal(db.events.length, 1);
  redis.up = true;
  publish(db, redis, T, "X");
  inst.poll();
  assert.equal(inst.mode, "live");
  assert.deepEqual(c.seen, [2]); // event 1 reached the client through the PostgreSQL resync, not Redis
});

test("MOCKED: Redis memory full (eviction off) → XADD rejected, PostgreSQL unaffected", () => {
  const redis = new MockRedis();
  redis.maxBytes = 200;
  const db = new Db();
  const T = "ev:default:a";
  let rejected = 0;
  for (let k = 0; k < 20; k++) {
    try {
      redis.xadd(T, { dbId: k, type: "PROCTORING_VIOLATION" });
    } catch {
      rejected++;
    }
    db.append({ k });
  }
  assert.ok(rejected > 0);
  assert.equal(db.events.length, 20);
});

test("MOCKED: an instance with no clients for a topic issues no commands", () => {
  const redis = new MockRedis();
  const db = new Db();
  const inst = new Instance("v", redis, db);
  let calls = 0;
  const orig = redis.xrange.bind(redis);
  redis.xrange = (...a) => {
    calls++;
    return orig(...a);
  };
  inst.cursors.set("ev:default:a", "0-0");
  inst.poll();
  assert.equal(calls, 0);
});
