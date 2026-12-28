/**
 * The background worker (src/server/jobs/worker.ts) and the assessment.time_sweep handler
 * (src/server/jobs/handlers/assessment-time-sweep.ts), over the in-memory FakeJobStore and fake or
 * mocked services. NO DATABASE: the closure rules themselves run against real MySQL in
 * tests/integration-mysql/job-worker.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { assessmentTimeSweepHandler, type TimeSweepServices } from "@/server/jobs/handlers/assessment-time-sweep";
import { tickJobPolicy } from "@/server/jobs/policy";
import type { JobLogEntry } from "@/server/jobs/runner";
import { ASSESSMENT_TIME_SWEEP, PROCTORING_EVIDENCE_PURGE, ASSESSMENT_TIME_SWEEP_TYPE, slotDedupeKey, slotStart } from "@/server/jobs/scheduler";
import { JobInterruptedError, type ClaimedJob, type JobContext, type JobHandler } from "@/server/jobs/types";
import { JobWorker, RECURRING_JOBS, implementedHandlers, recurringJobsFor } from "@/server/jobs/worker";
import { FakeJobStore } from "../support/fake-job-store";

const services = vi.hoisted(() => ({ sync: vi.fn(), close: vi.fn() }));
vi.mock("@/server/services/assessments", () => ({ syncTimeBasedStatuses: services.sync }));
vi.mock("@/server/services/attempts", () => ({ closeExpiredAttempts: services.close }));

afterEach(() => {
  services.sync.mockReset();
  services.close.mockReset();
  vi.useRealTimers();
});

const CLAIM_TIME = new Date("2026-12-09T10:00:31.250Z");

function context(): { ctx: JobContext; controller: AbortController } {
  const controller = new AbortController();
  const job: ClaimedJob = {
    id: "job-1",
    type: ASSESSMENT_TIME_SWEEP_TYPE,
    payload: null,
    attempts: 1,
    maxAttempts: 3,
    leaseOwner: "w#1",
    claimedAt: CLAIM_TIME,
    leaseExpiresAt: new Date(CLAIM_TIME.getTime() + 60_000),
  };
  return {
    controller,
    ctx: {
      job,
      now: CLAIM_TIME,
      signal: controller.signal,
      throwIfInterrupted: () => {
        if (controller.signal.aborted) throw new JobInterruptedError("shutdown");
      },
    },
  };
}

/** A tiny model of the two services: due transitions / expired attempts are applied once. */
function statefulServices() {
  const state = { scheduledDue: 2, expiredOpen: 3, calls: [] as string[] };
  const svc: TimeSweepServices = {
    async syncTimeBasedStatuses() {
      state.calls.push("sync");
      const n = state.scheduledDue;
      state.scheduledDue = 0;
      return n;
    },
    async closeExpiredAttempts() {
      state.calls.push("close");
      const n = state.expiredOpen;
      state.expiredOpen = 0;
      return n;
    },
  };
  return { state, load: async () => svc };
}

describe("assessment.time_sweep handler", () => {
  it("is the scheduler's recurring tick: same type and period; the scheduled maxAttempts is the tick policy's", () => {
    const h = assessmentTimeSweepHandler();
    expect(h.type).toBe("assessment.time_sweep");
    expect(h.retry).toEqual({ kind: "tick", periodMs: 30_000 });
    expect(ASSESSMENT_TIME_SWEEP.maxAttempts).toBe(tickJobPolicy(30_000).maxAttempts);
  });

  it("calls the existing services — statuses first, then expired attempts — with the claim's database time, for every assessment", async () => {
    services.sync.mockResolvedValue(1);
    services.close.mockResolvedValue(4);
    const log: JobLogEntry[] = [];
    const { ctx } = context();
    await assessmentTimeSweepHandler({ log: (e) => log.push(e) }).run(ctx);
    expect(services.sync).toHaveBeenCalledTimes(1);
    expect(services.close).toHaveBeenCalledTimes(1);
    // No assessment filter: the sweep covers all assessments.
    expect(services.sync.mock.calls[0]).toEqual([CLAIM_TIME]);
    expect(services.close.mock.calls[0]).toEqual([CLAIM_TIME]);
    expect(services.sync.mock.invocationCallOrder[0]).toBeLessThan(services.close.mock.invocationCallOrder[0]);
    expect(log).toEqual([{ evt: "assessment.time_sweep", jobId: "job-1", now: CLAIM_TIME.toISOString(), assessmentsDue: 1, attemptsClosed: 4 }]);
  });

  it("interrupted before it starts: runs nothing and stops at the safe point", async () => {
    const { ctx, controller } = context();
    controller.abort("shutdown");
    await expect(assessmentTimeSweepHandler().run(ctx)).rejects.toBeInstanceOf(JobInterruptedError);
    expect(services.sync).not.toHaveBeenCalled();
    expect(services.close).not.toHaveBeenCalled();
  });

  it("interrupted during the status step: that step finishes, the attempt step is left to the next sweep", async () => {
    const { ctx, controller } = context();
    services.sync.mockImplementation(async () => {
      controller.abort("shutdown");
      return 0;
    });
    await expect(assessmentTimeSweepHandler().run(ctx)).rejects.toBeInstanceOf(JobInterruptedError);
    expect(services.sync).toHaveBeenCalledTimes(1);
    expect(services.close).not.toHaveBeenCalled();
  });

  it("a service failure propagates (the runner retries the tick); nothing is swallowed", async () => {
    services.sync.mockResolvedValue(0);
    services.close.mockRejectedValue(new Error("lock wait timeout"));
    await expect(assessmentTimeSweepHandler().run(context().ctx)).rejects.toThrow("lock wait timeout");
  });

  it("repeated runs are safe: the second run finds nothing left to change", async () => {
    const { state, load } = statefulServices();
    const log: JobLogEntry[] = [];
    const h = assessmentTimeSweepHandler({ services: load, log: (e) => log.push(e) });
    await h.run(context().ctx);
    await h.run(context().ctx);
    expect(state.calls).toEqual(["sync", "close", "sync", "close"]);
    expect(log.map((e) => [e.assessmentsDue, e.attemptsClosed])).toEqual([
      [2, 3],
      [0, 0],
    ]);
  });
});

describe("worker registry", () => {
  it("registers only implemented handlers: today the time sweep", () => {
    expect(implementedHandlers(() => {}).map((h) => h.type)).toEqual(["assessment.time_sweep", "proctoring.evidence_purge"]);
    expect(RECURRING_JOBS.map((j) => j.type)).toEqual(["assessment.time_sweep", "proctoring.evidence_purge"]);
  });

  it("schedules only recurring jobs that have a handler, and refuses a handler whose period differs", () => {
    const other: JobHandler = { type: "outbox.drain", retry: { kind: "normal" }, run: async () => {} };
    expect(recurringJobsFor([other])).toEqual([]);
    expect(recurringJobsFor(implementedHandlers(() => {}))).toEqual([{ ...ASSESSMENT_TIME_SWEEP }, { ...PROCTORING_EVIDENCE_PURGE }]);
    const wrong: JobHandler = { type: ASSESSMENT_TIME_SWEEP_TYPE, retry: { kind: "tick", periodMs: 60_000 }, run: async () => {} };
    expect(() => recurringJobsFor([wrong])).toThrow(/same period/);
    expect(() => new JobWorker({ store: new FakeJobStore(), handlers: [] })).toThrow(/at least one handler/);
  });
});

/** A worker over the fake store whose time-sweep handler uses fake services. */
function workerFor(store: FakeJobStore, opts: { load?: () => Promise<TimeSweepServices>; shutdownGraceMs?: number; leaseMs?: number; renewEveryMs?: number; workerId?: string } = {}) {
  const log: JobLogEntry[] = [];
  const handler = assessmentTimeSweepHandler({ services: opts.load ?? statefulServices().load, log: (e) => log.push(e) });
  const worker = new JobWorker({
    store,
    handlers: [handler],
    log: (e) => log.push(e),
    workerId: opts.workerId ?? "worker-a",
    pollMs: 100,
    checkEveryMs: 100,
    leaseMs: opts.leaseMs ?? 60_000,
    renewEveryMs: opts.renewEveryMs ?? 20_000,
    shutdownGraceMs: opts.shutdownGraceMs ?? 1_000,
    random: () => 0.5,
  });
  return { worker, log };
}

const sweepRows = (store: FakeJobStore) => [...store.rows.values()].filter((r) => r.type === ASSESSMENT_TIME_SWEEP_TYPE);

describe("JobWorker — until idle", () => {
  it("schedules this slot's sweep from database time, claims it and runs it to SUCCEEDED", async () => {
    const store = new FakeJobStore();
    const { state, load } = statefulServices();
    const { worker, log } = workerFor(store, { load });
    const result = await worker.runUntilIdle();
    expect(result.claimed).toBe(1);
    const [row] = sweepRows(store);
    expect(row).toMatchObject({ status: "SUCCEEDED", attempts: 1, dedupeKey: slotDedupeKey(ASSESSMENT_TIME_SWEEP_TYPE, slotStart(new Date(store.dbNow), 30_000)) });
    expect(state.calls).toEqual(["sync", "close"]);
    expect(log.find((e) => e.evt === "assessment.time_sweep")).toMatchObject({ assessmentsDue: 2, attemptsClosed: 3 });
    await worker.stop();
  });

  it("the same slot is never run twice; the next slot is", async () => {
    const store = new FakeJobStore();
    const { state, load } = statefulServices();
    const first = workerFor(store, { load }).worker;
    await first.runUntilIdle();
    await first.stop();
    const again = workerFor(store, { load }).worker;
    expect((await again.runUntilIdle()).claimed).toBe(0);
    await again.stop();
    store.advance(30_000);
    const next = workerFor(store, { load }).worker;
    expect((await next.runUntilIdle()).claimed).toBe(1);
    await next.stop();
    expect(sweepRows(store).map((r) => r.status)).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(state.calls).toEqual(["sync", "close", "sync", "close"]);
  });

  it("while another worker holds a live sweep, nothing new is scheduled or claimed", async () => {
    const store = new FakeJobStore();
    store.add({ id: "held", type: ASSESSMENT_TIME_SWEEP_TYPE, status: "RUNNING", attempts: 1, maxAttempts: 3, leaseOwner: "other#1", leaseExpiresAt: store.dbNow + 60_000 });
    const { worker } = workerFor(store);
    expect((await worker.runUntilIdle()).claimed).toBe(0);
    await worker.stop();
    expect(sweepRows(store)).toHaveLength(1);
    expect(store.get("held")).toMatchObject({ status: "RUNNING", leaseOwner: "other#1" });
  });

  it("crash recovery: a sweep whose worker died (lease expired) is recovered and then run", async () => {
    const store = new FakeJobStore();
    store.add({ id: "orphan", type: ASSESSMENT_TIME_SWEEP_TYPE, status: "RUNNING", attempts: 1, maxAttempts: 3, leaseOwner: "dead#1", leaseExpiresAt: store.dbNow - 1 });
    const { worker, log } = workerFor(store);
    await worker.runUntilIdle();
    await worker.stop();
    expect(store.get("orphan")).toMatchObject({ status: "PENDING", attempts: 1, leaseOwner: null });
    expect(log.some((e) => e.evt === "job.recovered" && e.jobId === "orphan")).toBe(true);
    store.advance(10_000); // past the tick retry delay (≤ 5 s for attempt 1)
    const later = workerFor(store).worker;
    await later.runUntilIdle();
    await later.stop();
    expect(store.get("orphan")).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("JobWorker — continuous operation and shutdown", () => {
  it("start(): schedules and runs the sweep without any page visit; stop() ends scheduling and claiming", async () => {
    const store = new FakeJobStore();
    const { worker, log } = workerFor(store);
    worker.start();
    await vi.waitFor(() => expect(sweepRows(store).map((r) => r.status)).toEqual(["SUCCEEDED"]), { timeout: 3_000 });
    const stopped = worker.stop();
    expect(worker.stop()).toBe(stopped); // idempotent
    expect(await stopped).toEqual({ settled: 0, abandoned: 0 });
    // A new slot after the stop: nothing is scheduled or claimed any more.
    store.advance(30_000);
    const callsAfterStop = store.calls.length;
    await new Promise((r) => setTimeout(r, 350));
    expect(store.calls.length).toBe(callsAfterStop);
    expect(sweepRows(store)).toHaveLength(1);
    expect(log.map((e) => e.evt)).toEqual(expect.arrayContaining(["worker.started", "job_scheduled", "job.claimed", "job.succeeded", "worker.stopping", "worker.stopped"]));
  });

  it("a sweep in progress at shutdown finishes within the grace period and is recorded", async () => {
    const store = new FakeJobStore();
    const gate = deferred();
    const entered = deferred();
    const load = async (): Promise<TimeSweepServices> => ({
      syncTimeBasedStatuses: async () => {
        entered.resolve();
        await gate.promise;
        return 0;
      },
      closeExpiredAttempts: async () => 0,
    });
    const { worker } = workerFor(store, { load, shutdownGraceMs: 2_000 });
    worker.start();
    await entered.promise;
    const stopping = worker.stop();
    setTimeout(() => gate.resolve(), 100);
    // The status step finished; the safe point before the attempt step then sees the shutdown, so the
    // job is released (attempt given back) rather than recorded as failed.
    expect(await stopping).toEqual({ settled: 1, abandoned: 0 });
    expect(sweepRows(store)[0]).toMatchObject({ status: "PENDING", attempts: 0, leaseOwner: null });
  });

  it("a sweep still running after the grace period is abandoned (no write); after its lease expires another worker runs it, and the old worker can't overwrite that", async () => {
    const store = new FakeJobStore();
    const gate = deferred();
    const entered = deferred();
    const slow = async (): Promise<TimeSweepServices> => ({
      syncTimeBasedStatuses: async () => 0,
      closeExpiredAttempts: async () => {
        entered.resolve();
        await gate.promise;
        return 1;
      },
    });
    const a = workerFor(store, { load: slow, shutdownGraceMs: 100, leaseMs: 1_000, renewEveryMs: 400, workerId: "worker-a" });
    a.worker.start();
    await entered.promise;
    expect(await a.worker.stop()).toEqual({ settled: 0, abandoned: 1 });
    const [row] = sweepRows(store);
    expect(row).toMatchObject({ status: "RUNNING", attempts: 1 });
    expect(row.leaseOwner).toMatch(/^worker-a#/);

    // Lease expires (database time); worker B recovers it, then runs it.
    store.advance(2_000);
    const b = workerFor(store, { workerId: "worker-b" });
    await b.worker.runUntilIdle();
    store.advance(10_000);
    await b.worker.runUntilIdle();
    await b.worker.stop();
    expect(store.get(row.id)).toMatchObject({ status: "SUCCEEDED", attempts: 2 });

    // The old worker's handler finally returns: nothing is written over B's result.
    gate.resolve();
    await vi.waitFor(() => expect(a.log.some((e) => e.evt === "job.abandoned" && e.cause === "settled_after_shutdown")).toBe(true));
    expect(store.get(row.id)).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
  });

  it("stop() during an until-idle run ends it", async () => {
    const store = new FakeJobStore();
    const gate = deferred();
    const entered = deferred();
    const load = async (): Promise<TimeSweepServices> => ({
      syncTimeBasedStatuses: async () => {
        entered.resolve();
        await gate.promise;
        return 0;
      },
      closeExpiredAttempts: async () => 0,
    });
    const { worker } = workerFor(store, { load });
    const run = worker.runUntilIdle();
    await entered.promise;
    const stopping = worker.stop();
    gate.resolve();
    await stopping;
    expect(await run).toMatchObject({ claimed: 1 });
    expect(worker.isStopping).toBe(true);
  });
});
