/**
 * Durable job runner (Task 3.3F, phase 1). MOCKED: the runner runs against FakeJobStore
 * (tests/support/fake-job-store.ts), an in-memory store with its own "database clock" that mirrors the
 * SQL stores' ownership, expiry and claiming rules. No database is involved; the SQL itself is checked
 * in job-store.test.ts and is validated on a real MySQL server in tests/integration-mysql/.
 */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attemptsExhausted, NORMAL_JOB_POLICY, retryDelayMs, tickJobPolicy } from "@/server/jobs/policy";
import { installShutdownSignals, JobRunner, LEASE_EXPIRED_ERROR, type JobLogEntry, type JobRunnerOptions } from "@/server/jobs/runner";
import { JobInterruptedError, PermanentJobError, type JobContext, type JobHandler } from "@/server/jobs/types";
import { FakeJobStore } from "../support/fake-job-store";

const LEASE = 60_000;

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function handler(type: string, run: (ctx: JobContext) => Promise<void>, retry: JobHandler["retry"] = { kind: "normal" }): JobHandler {
  return { type, retry, run };
}

/** A handler that waits at a safe point until the runner interrupts it (or `finish` resolves). */
function cooperative(type: string) {
  const finish = deferred();
  const started = deferred();
  const h = handler(type, async (ctx) => {
    started.resolve();
    await Promise.race([finish.promise, new Promise((r) => ctx.signal.addEventListener("abort", r, { once: true }))]);
    ctx.throwIfInterrupted();
  });
  return { h, finish, started };
}

let tokenSeq = 0;
function makeRunner(store: FakeJobStore, handlers: JobHandler[], options: Partial<JobRunnerOptions> = {}) {
  const logs: JobLogEntry[] = [];
  const runner = new JobRunner({
    store,
    handlers,
    workerId: "worker-a",
    token: () => `t${++tokenSeq}`,
    log: (e) => logs.push(e),
    random: () => 0.5,
    shutdownGraceMs: 50,
    ...options,
  });
  return { runner, logs };
}

const settled = (runner: JobRunner) => vi.waitFor(() => expect(runner.activeCount).toBe(0));
const evts = (logs: JobLogEntry[]) => logs.map((l) => l.evt);

afterEach(() => {
  vi.useRealTimers();
});

describe("retry policy (approved defaults)", () => {
  it("normal jobs: 5 attempts, 30 s · 2^(n-1) capped at 30 min, equal jitter", () => {
    expect(NORMAL_JOB_POLICY).toEqual({ maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 1_800_000 });
    const ceilings = [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000];
    ceilings.forEach((ceiling, i) => {
      expect(retryDelayMs(NORMAL_JOB_POLICY, i + 1, () => 0)).toBe(ceiling / 2);
      expect(retryDelayMs(NORMAL_JOB_POLICY, i + 1, () => 0.999999)).toBeLessThan(ceiling);
      expect(retryDelayMs(NORMAL_JOB_POLICY, i + 1, () => 0.999999)).toBeGreaterThanOrEqual(ceiling - 1);
    });
    expect(retryDelayMs(NORMAL_JOB_POLICY, 10_000, () => 0.5)).toBeLessThanOrEqual(1_800_000);
  });

  it("recurring ticks: 3 attempts, 5 s · 2^(n-1) capped at the period", () => {
    const p = tickJobPolicy(30_000);
    expect(p).toEqual({ maxAttempts: 3, baseDelayMs: 5_000, maxDelayMs: 30_000 });
    expect([1, 2, 3, 4, 5].map((n) => retryDelayMs(p, n, () => 0))).toEqual([2_500, 5_000, 10_000, 15_000, 15_000]);
    for (let n = 1; n < 30; n++) expect(retryDelayMs(tickJobPolicy(10_000), n, () => 0.999999)).toBeLessThan(10_000);
    expect(() => tickJobPolicy(0)).toThrow();
  });

  it("attempts are exhausted when the claim count reaches maxAttempts", () => {
    expect(attemptsExhausted({ attempts: 4, maxAttempts: 5 })).toBe(false);
    expect(attemptsExhausted({ attempts: 5, maxAttempts: 5 })).toBe(true);
  });
});

describe("JobRunner — claiming and completion", () => {
  it("runs a due job once and records SUCCEEDED; the handler's `now` is the database claim time", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j1", type: "t.a" });
    const seen: Date[] = [];
    const { runner, logs } = makeRunner(store, [handler("t.a", async (ctx) => void seen.push(ctx.now))]);
    // The application clock is far from the database clock; it must not matter.
    vi.useFakeTimers({ now: Date.UTC(2031, 0, 1), toFake: ["Date"] });
    expect(await runner.runOnce()).toBe(1);
    await settled(runner);
    expect(store.get("j1")).toMatchObject({ status: "SUCCEEDED", attempts: 1, leaseOwner: null, leaseExpiresAt: null, completedAt: store.dbNow });
    expect(seen).toEqual([new Date(store.dbNow)]);
    expect(evts(logs)).toEqual(["job.claimed", "job.succeeded"]);
  });

  it("claims only due jobs (database clock) of registered types, oldest first, up to free slots", async () => {
    const store = new FakeJobStore();
    store.add({ id: "future", type: "t.a", runAt: store.dbNow + 1_000 });
    store.add({ id: "other-type", type: "t.unknown" });
    store.add({ id: "old", type: "t.a", runAt: store.dbNow - 5_000 });
    store.add({ id: "new", type: "t.a", runAt: store.dbNow - 1_000 });
    store.add({ id: "newest", type: "t.a" });
    const order: string[] = [];
    const gate = deferred();
    const { runner } = makeRunner(store, [handler("t.a", async (ctx) => (order.push(ctx.job.id), gate.promise))], { concurrency: 2 });
    vi.useFakeTimers({ now: Date.UTC(2031, 0, 1), toFake: ["Date"] }); // app clock ahead: still not due
    expect(await runner.runOnce()).toBe(2);
    expect(order).toEqual(["old", "new"]);
    expect(await runner.runOnce()).toBe(0); // no free slot
    gate.resolve();
    await settled(runner);
    expect(await runner.runOnce()).toBe(1); // "newest"
    await settled(runner);
    expect(store.get("future").status).toBe("PENDING");
    store.advance(1_000);
    expect(await runner.runOnce()).toBe(1);
    await settled(runner);
    expect(store.get("future").status).toBe("SUCCEEDED");
    expect(store.get("other-type")).toMatchObject({ status: "PENDING", attempts: 0 });
  });

  it("a job already over its attempt limit is marked DEAD without running", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a", attempts: 5, maxAttempts: 5 });
    const run = vi.fn(async () => {});
    const { runner, logs } = makeRunner(store, [handler("t.a", run)]);
    await runner.runOnce();
    await settled(runner);
    expect(run).not.toHaveBeenCalled();
    expect(store.get("j")).toMatchObject({ status: "DEAD", attempts: 6 });
    expect(logs.find((l) => l.evt === "job.dead")).toMatchObject({ cause: "attempt_limit" });
  });

  it("rejects duplicate handlers and unsafe timing settings", () => {
    const store = new FakeJobStore();
    const h = handler("t.a", async () => {});
    expect(() => makeRunner(store, [h, h])).toThrow(/Two handlers/);
    expect(() => makeRunner(store, [h], { leaseMs: 30_000, renewEveryMs: 20_000 })).toThrow(/renewEveryMs/);
    expect(() => makeRunner(store, [h], { shutdownGraceMs: LEASE })).toThrow(/shutdownGraceMs/);
    expect(() => makeRunner(store, [h], { concurrency: 0 })).toThrow(/concurrency/);
  });
});

describe("JobRunner — failures and retries", () => {
  it("a normal job retries with backoff by database time and goes DEAD after 5 attempts", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a", maxAttempts: NORMAL_JOB_POLICY.maxAttempts });
    let runs = 0;
    const { runner, logs } = makeRunner(store, [handler("t.a", async () => (runs++, Promise.reject(new Error("upstream unavailable"))))]);
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await runner.runOnce()).toBe(1);
      await settled(runner);
      const row = store.get("j");
      expect(row.attempts).toBe(attempt);
      if (attempt < 5) {
        const delay = retryDelayMs(NORMAL_JOB_POLICY, attempt, () => 0.5);
        expect(row).toMatchObject({ status: "PENDING", runAt: store.dbNow + delay, lastError: "Error: upstream unavailable" });
        store.advance(delay - 1);
        expect(await runner.runOnce()).toBe(0); // not yet due by the database clock
        store.advance(1);
      }
    }
    expect(runs).toBe(5);
    expect(store.get("j")).toMatchObject({ status: "DEAD", completedAt: store.dbNow, lastError: "Error: upstream unavailable" });
    expect(evts(logs).filter((e) => e === "job.retry")).toHaveLength(4);
    expect(logs.at(-1)).toMatchObject({ evt: "job.dead", cause: "attempts_exhausted", errorName: "Error", attempt: 5 });
    expect(await runner.runOnce()).toBe(0);
  });

  it("a recurring tick retries 3 times with its own backoff, capped at the period", async () => {
    const store = new FakeJobStore();
    const period = 30_000;
    store.add({ id: "tick", type: "t.tick", maxAttempts: tickJobPolicy(period).maxAttempts });
    const { runner } = makeRunner(store, [handler("t.tick", async () => Promise.reject(new Error("boom")), { kind: "tick", periodMs: period })]);
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = store.dbNow;
      await runner.runOnce();
      await settled(runner);
      const row = store.get("tick");
      if (attempt < 3) {
        delays.push(row.runAt - before);
        store.advance(row.runAt - before);
      }
    }
    expect(delays).toEqual([3_750, 7_500]);
    expect(store.get("tick")).toMatchObject({ status: "DEAD", attempts: 3 });
  });

  it("a PermanentJobError goes straight to DEAD on the first attempt", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const { runner, logs } = makeRunner(store, [handler("t.a", async () => Promise.reject(new PermanentJobError("payload v9 is not supported")))]);
    await runner.runOnce();
    await settled(runner);
    expect(store.get("j")).toMatchObject({ status: "DEAD", attempts: 1, lastError: "PermanentJobError: payload v9 is not supported" });
    expect(logs.at(-1)).toMatchObject({ evt: "job.dead", cause: "permanent_error" });
  });

  it("a failed completion write is logged; the lease expires and recovery retries the job (attempt counted)", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    store.failNext.set("complete", 1);
    const { runner, logs } = makeRunner(store, [handler("t.a", async () => {})]);
    await runner.runOnce();
    await settled(runner);
    expect(logs.at(-1)).toMatchObject({ evt: "job.write_failed", op: "complete", errorName: "Error" });
    expect(store.get("j")).toMatchObject({ status: "RUNNING", attempts: 1 });
    store.advance(LEASE + 1);
    await runner.recover();
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 1, lastError: LEASE_EXPIRED_ERROR });
  });
});

describe("JobRunner — crashes, lease expiry and recovery", () => {
  it("a crashed worker's job is recovered after its lease expires (database time), keeping the attempt", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    // "Worker X" claims, then dies without writing anything.
    const [claimed] = await store.claimDue({ leaseOwner: "worker-x#1", types: ["t.a"], limit: 1, leaseMs: LEASE });
    expect(claimed.attempts).toBe(1);
    const { runner, logs } = makeRunner(store, [handler("t.a", async () => {})]);
    store.advance(LEASE); // exactly at expiry: not yet expired
    expect(await runner.runOnce()).toBe(0);
    expect(store.get("j").status).toBe("RUNNING");
    store.advance(1);
    await runner.recover();
    const delay = retryDelayMs(NORMAL_JOB_POLICY, 1, () => 0.5);
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 1, runAt: store.dbNow + delay, leaseOwner: null, lastError: LEASE_EXPIRED_ERROR });
    expect(logs.at(-1)).toMatchObject({ evt: "job.recovered", jobId: "j", cause: "lease_expired" });
    store.advance(delay);
    await runner.runOnce();
    await settled(runner);
    expect(store.get("j")).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
  });

  it("recovery marks DEAD a job whose crash used its last attempt", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a", attempts: 4, maxAttempts: 5 });
    await store.claimDue({ leaseOwner: "worker-x#1", types: ["t.a"], limit: 1, leaseMs: LEASE });
    store.advance(LEASE + 1);
    const { runner, logs } = makeRunner(store, [handler("t.a", async () => {})]);
    await runner.recover();
    expect(store.get("j")).toMatchObject({ status: "DEAD", attempts: 5, completedAt: store.dbNow });
    expect(logs.at(-1)).toMatchObject({ evt: "job.dead", cause: "lease_expired" });
  });

  it("recovery failures are logged and claiming still proceeds", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    store.failNext.set("recoverExpired", 1);
    const { runner, logs } = makeRunner(store, [handler("t.a", async () => {})]);
    expect(await runner.runOnce()).toBe(1);
    await settled(runner);
    expect(logs[0]).toMatchObject({ evt: "worker.recover_failed" });
    expect(store.get("j").status).toBe("SUCCEEDED");
  });
});

describe("JobRunner — lease renewal and stale ownership", () => {
  it("renewal extends the lease from database time while the handler runs", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const gate = deferred();
    const { runner } = makeRunner(store, [handler("t.a", () => gate.promise)]);
    await runner.runOnce();
    store.advance(20_000);
    await runner.renewLeases();
    expect(store.get("j").leaseExpiresAt).toBe(store.dbNow + LEASE);
    store.advance(50_000); // past the original expiry, within the renewed one
    await runner.recover();
    expect(store.get("j").status).toBe("RUNNING");
    gate.resolve();
    await settled(runner);
    expect(store.get("j").status).toBe("SUCCEEDED");
  });

  it("a stale worker cannot complete a job another worker has taken over", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const slow = deferred();
    const a = makeRunner(store, [handler("t.a", () => slow.promise)], { workerId: "worker-a" });
    const b = makeRunner(store, [handler("t.a", async () => {})], { workerId: "worker-b" });
    await a.runner.runOnce();
    const ownerA = store.get("j").leaseOwner;
    // A stalls past its lease (no renewal); B recovers and, after the backoff, runs the job.
    store.advance(LEASE + 1);
    await b.runner.recover();
    store.advance(retryDelayMs(NORMAL_JOB_POLICY, 1, () => 0.5));
    await b.runner.runOnce();
    await settled(b.runner);
    expect(store.get("j")).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
    // A's handler finally returns: its ownership-checked completion matches nothing.
    slow.resolve();
    await settled(a.runner);
    expect(a.logs.at(-1)).toMatchObject({ evt: "job.lease_lost", op: "complete" });
    expect(store.get("j")).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
    expect(ownerA).not.toBe(null);
  });

  it("every ownership-checked write is refused for a stale or wrong claim", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const [job] = await store.claimDue({ leaseOwner: "w#1", types: ["t.a"], limit: 1, leaseMs: LEASE });
    const wrongOwner = { ...job, leaseOwner: "w#2" };
    const wrongAttempt = { ...job, attempts: job.attempts + 1 };
    for (const lease of [wrongOwner, wrongAttempt]) {
      expect(await store.renewLease(lease, LEASE)).toBe(false);
      expect(await store.complete(lease)).toBe(false);
      expect(await store.retry(lease, { delayMs: 0, error: "x" })).toBe(false);
      expect(await store.fail(lease, { error: "x" })).toBe(false);
      expect(await store.release(lease)).toBe(false);
    }
    store.advance(LEASE); // expired by database time, not yet recovered
    expect(await store.complete(job)).toBe(false);
    expect(await store.release(job)).toBe(false);
    expect(store.get("j")).toMatchObject({ status: "RUNNING", attempts: 1 });
  });

  it("a renewal that finds the lease lost interrupts the handler and nothing more is written", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const reasons: unknown[] = [];
    const { runner, logs } = makeRunner(store, [
      handler("t.a", async (ctx) => {
        await new Promise((r) => ctx.signal.addEventListener("abort", r, { once: true }));
        reasons.push(ctx.signal.reason);
        ctx.throwIfInterrupted();
      }),
    ]);
    await runner.runOnce();
    store.advance(LEASE + 1); // the event loop stalled; the lease expired
    await runner.renewLeases();
    await settled(runner);
    expect(reasons).toEqual(["lease_lost"]);
    expect(evts(logs)).toEqual(["job.claimed", "job.lease_lost", "job.result_discarded"]);
    expect(store.calls.filter((c) => ["complete", "retry", "fail", "release"].includes(c))).toEqual([]);
    expect(store.get("j")).toMatchObject({ status: "RUNNING", attempts: 1 });
  });

  it("if renewals keep failing for a whole lease length, the handler is interrupted", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    let mono = 0;
    const { runner, logs } = makeRunner(store, [handler("t.a", (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new JobInterruptedError(ctx.signal.reason)), { once: true })))], {
      monotonicNow: () => mono,
    });
    await runner.runOnce();
    store.failNext.set("renewLease", 10);
    mono = 30_000;
    await runner.renewLeases();
    expect(runner.activeCount).toBe(1);
    mono = LEASE;
    await runner.renewLeases();
    await settled(runner);
    expect(evts(logs)).toContain("job.lease_unconfirmed");
    expect(logs.at(-1)).toMatchObject({ evt: "job.result_discarded", cause: "lease_unconfirmed" });
    expect(store.get("j").status).toBe("RUNNING");
  });
});

describe("JobRunner — graceful shutdown", () => {
  it("releases a job stopped at a safe point without using up an attempt", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a", attempts: 2 });
    const c = cooperative("t.a");
    const { runner, logs } = makeRunner(store, [c.h]);
    await runner.runOnce();
    await c.started.promise;
    expect(store.get("j").attempts).toBe(3);
    store.advance(1_234);
    expect(await runner.stop()).toEqual({ settled: 1, abandoned: 0 });
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 2, runAt: store.dbNow, leaseOwner: null, leaseExpiresAt: null });
    expect(logs.find((l) => l.evt === "job.released")).toMatchObject({ jobId: "j", started: true });
    expect(await runner.runOnce()).toBe(0); // a stopped runner claims nothing
    // Another worker can take it straight away.
    const other = makeRunner(store, [handler("t.a", async () => {})], { workerId: "worker-b" });
    expect(await other.runner.runOnce()).toBe(1);
    await settled(other.runner);
    expect(store.get("j")).toMatchObject({ status: "SUCCEEDED", attempts: 3 });
  });

  it("records the outcome of a handler that finishes during the grace period", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const done = deferred();
    const { runner } = makeRunner(store, [handler("t.a", () => done.promise)], { shutdownGraceMs: 1_000 });
    await runner.runOnce();
    const stopping = runner.stop();
    done.resolve();
    expect(await stopping).toEqual({ settled: 1, abandoned: 0 });
    expect(store.get("j")).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
  });

  it("abandons a handler still busy after the grace period: no write; the lease expires and the attempt counts", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const never = deferred();
    const { runner, logs } = makeRunner(store, [handler("t.a", () => never.promise)], { shutdownGraceMs: 20 });
    await runner.runOnce();
    expect(await runner.stop()).toEqual({ settled: 0, abandoned: 1 });
    expect(logs.find((l) => l.evt === "job.abandoned")).toMatchObject({ cause: "shutdown_grace_exceeded" });
    never.resolve(); // settles after shutdown: still no write
    await settled(runner);
    expect(store.calls.filter((c) => ["complete", "retry", "fail", "release"].includes(c))).toEqual([]);
    expect(store.get("j")).toMatchObject({ status: "RUNNING", attempts: 1 });
    store.advance(LEASE + 1);
    const next = makeRunner(store, [handler("t.a", async () => {})], { workerId: "worker-b" });
    await next.runner.recover();
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 1 });
  });

  it("a handler failure during shutdown that is not a safe-point stop still counts as a failure", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const { runner } = makeRunner(store, [
      handler("t.a", (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("socket closed mid-call")), { once: true }))),
    ]);
    await runner.runOnce();
    await runner.stop();
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 1, lastError: "Error: socket closed mid-call" });
  });

  it("a pass that has not claimed yet when stop() begins claims nothing", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const run = vi.fn(async () => {});
    const { runner } = makeRunner(store, [handler("t.a", run)]);
    const pass = runner.runOnce(); // still recovering…
    await runner.stop(); // …when shutdown starts
    expect(await pass).toBe(0);
    expect(store.calls).not.toContain("claimDue");
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 0 });
  });

  it("jobs whose claim was in flight when stop() began are released unstarted", async () => {
    const store = new FakeJobStore();
    store.add({ id: "j", type: "t.a" });
    const run = vi.fn(async () => {});
    const { runner, logs } = makeRunner(store, [handler("t.a", run)]);
    const claim = store.claimDue.bind(store);
    let stopping: Promise<unknown> = Promise.resolve();
    store.claimDue = async (args) => {
      const jobs = await claim(args);
      stopping = runner.stop(); // shutdown starts while the claim's result is on its way back
      return jobs;
    };
    expect(await runner.runOnce()).toBe(1);
    await stopping;
    expect(run).not.toHaveBeenCalled();
    expect(store.get("j")).toMatchObject({ status: "PENDING", attempts: 0, leaseOwner: null });
    expect(logs.find((l) => l.evt === "job.released")).toMatchObject({ started: false });
  });

  it("SIGTERM/SIGINT stop the runner once; a second signal exits immediately", async () => {
    const target = new EventEmitter();
    const stop = vi.fn(async () => ({ settled: 1, abandoned: 0 }));
    const onStopped = vi.fn();
    const exit = vi.fn();
    const remove = installShutdownSignals({ stop }, { onStopped, exit, target: target as never, log: () => {} });
    target.emit("SIGTERM", "SIGTERM");
    await vi.waitFor(() => expect(onStopped).toHaveBeenCalledWith({ settled: 1, abandoned: 0 }));
    expect(exit).not.toHaveBeenCalled();
    target.emit("SIGINT", "SIGINT");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    remove();
    expect(target.listenerCount("SIGTERM") + target.listenerCount("SIGINT")).toBe(0);
  });
});

describe("JobRunner — concurrency", () => {
  it("three workers sharing 200 jobs run each exactly once", async () => {
    const store = new FakeJobStore();
    for (let i = 0; i < 200; i++) store.add({ id: `j${String(i).padStart(3, "0")}`, type: "t.a" });
    const runs = new Map<string, number>();
    const work = handler("t.a", async (ctx) => {
      runs.set(ctx.job.id, (runs.get(ctx.job.id) ?? 0) + 1);
      for (let k = 0; k < 1 + (ctx.job.id.charCodeAt(3) % 3); k++) await Promise.resolve();
    });
    const workers = ["w1", "w2", "w3"].map((id) => makeRunner(store, [work], { workerId: id, concurrency: 2 }).runner);
    for (let round = 0; round < 500 && [...store.rows.values()].some((r) => r.status !== "SUCCEEDED"); round++) {
      await Promise.all(workers.map((w) => w.runOnce()));
      await Promise.resolve();
    }
    await Promise.all(workers.map(settled));
    expect([...store.rows.values()].every((r) => r.status === "SUCCEEDED" && r.attempts === 1)).toBe(true);
    expect(runs.size).toBe(200);
    expect([...runs.values()].every((n) => n === 1)).toBe(true);
  });
});

describe("JobRunner — logs", () => {
  it("never log payloads or error messages", async () => {
    const store = new FakeJobStore();
    store.add({ id: "a", type: "t.a", payload: { v: 1, token: "s3cr3t-payload-value" } });
    store.add({ id: "b", type: "t.a", payload: { v: 1, token: "s3cr3t-payload-value" } });
    const { runner, logs } = makeRunner(store, [
      handler("t.a", async (ctx) => {
        if (ctx.job.id === "b") throw new Error("failed for learner s3cr3t-learner@example.com");
      }),
    ]);
    await runner.runOnce();
    await settled(runner);
    const text = JSON.stringify(logs);
    expect(text).not.toContain("s3cr3t");
    expect(store.get("b").lastError).toContain("s3cr3t-learner"); // the message is kept on the row only
    expect(logs.find((l) => l.evt === "job.retry")).toMatchObject({ jobId: "b", errorName: "Error" });
  });
});
