/**
 * Recurring job scheduler (Task 3.3 phase 2, step 2). MOCKED: runs against FakeJobStore, an in-memory
 * store with its own "database clock" (`dbNow`) that only the test moves. The stores' real SQL for
 * now / hasUnfinished / ensureScheduled is covered in job-store.test.ts and the integration suites.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ASSESSMENT_TIME_SWEEP,
  ASSESSMENT_TIME_SWEEP_PERIOD_MS,
  ASSESSMENT_TIME_SWEEP_TYPE,
  RecurringScheduler,
  scheduleRecurringJob,
  SCHEDULER_DEFAULTS,
  slotDedupeKey,
  slotStart,
  type RecurringJob,
} from "@/server/jobs/scheduler";
import type { JobLogEntry } from "@/server/jobs/runner";
import { FakeJobStore } from "../support/fake-job-store";

const P = ASSESSMENT_TIME_SWEEP_PERIOD_MS;
const at = (iso: string) => new Date(iso);
const SWEEP = ASSESSMENT_TIME_SWEEP;

/** A fake store whose database clock reads `iso`. */
function storeAt(iso: string) {
  const store = new FakeJobStore();
  store.dbNow = Date.parse(iso);
  return store;
}
const sweepRows = (store: FakeJobStore) => [...store.rows.values()].filter((r) => r.type === ASSESSMENT_TIME_SWEEP_TYPE);

function scheduler(store: FakeJobStore, jobs: readonly RecurringJob[] = [SWEEP]) {
  const logs: JobLogEntry[] = [];
  return { s: new RecurringScheduler({ store, jobs, log: (e) => logs.push(e) }), logs };
}

afterEach(() => vi.useRealTimers());

describe("the assessment time sweep definition", () => {
  it("is assessment.time_sweep every 30 s, recorded with the tick policy's 3 attempts", () => {
    expect(SWEEP).toEqual({ type: "assessment.time_sweep", periodMs: 30_000, maxAttempts: 3 });
  });
});

describe("slotStart", () => {
  it.each([
    ["exactly on a boundary starts the new slot", "2026-12-09T10:00:30.000Z", "2026-12-09T10:00:30.000Z"],
    ["one millisecond before a boundary is still the old slot", "2026-12-09T10:00:29.999Z", "2026-12-09T10:00:00.000Z"],
    ["one millisecond after a boundary", "2026-12-09T10:00:30.001Z", "2026-12-09T10:00:30.000Z"],
    ["the last millisecond of a minute", "2026-12-09T10:00:59.999Z", "2026-12-09T10:00:30.000Z"],
    ["the full minute", "2026-12-09T10:01:00.000Z", "2026-12-09T10:01:00.000Z"],
    ["midnight UTC, crossing a day", "2026-12-09T23:59:59.999Z", "2026-12-09T23:59:30.000Z"],
    ["the Unix epoch", "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z"],
  ])("30 s: %s", (_name, now, expected) => {
    expect(slotStart(at(now), P).toISOString()).toBe(expected);
  });

  it("aligns other periods to the epoch as well", () => {
    expect(slotStart(at("2026-12-09T10:07:31.000Z"), 300_000).toISOString()).toBe("2026-12-09T10:05:00.000Z");
    expect(slotStart(at("2026-12-09T10:00:07.500Z"), 1_000).toISOString()).toBe("2026-12-09T10:00:07.000Z");
  });

  it("rejects an invalid period or time", () => {
    for (const bad of [0, 999, 1.5, 3_600_001, Number.NaN]) expect(() => slotStart(at("2026-12-09T10:00:00Z"), bad), String(bad)).toThrow(RangeError);
    expect(() => slotStart(new Date(Number.NaN), P)).toThrow(RangeError);
  });
});

describe("slot dedupe keys", () => {
  it("names the type and the slot start in UTC", () => {
    expect(slotDedupeKey(SWEEP.type, slotStart(at("2026-12-09T10:00:44.123Z"), P))).toBe("assessment.time_sweep:2026-12-09T10:00:30.000Z");
  });

  it("is stable for every time within one slot", () => {
    const keys = ["2026-12-09T10:00:30.000Z", "2026-12-09T10:00:41.500Z", "2026-12-09T10:00:59.999Z"].map((t) => slotDedupeKey(SWEEP.type, slotStart(at(t), P)));
    expect(new Set(keys).size).toBe(1);
  });

  it("differs for different slots, including neighbours across a boundary", () => {
    const a = slotDedupeKey(SWEEP.type, slotStart(at("2026-12-09T10:00:29.999Z"), P));
    const b = slotDedupeKey(SWEEP.type, slotStart(at("2026-12-09T10:00:30.000Z"), P));
    const c = slotDedupeKey(SWEEP.type, slotStart(at("2026-12-10T10:00:30.000Z"), P)); // same time of day, next day
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("does not depend on the time zone of the process", () => {
    // toISOString is always UTC; the key never uses local time formatting.
    expect(slotDedupeKey("t", new Date(Date.UTC(2026, 11, 9, 0, 0, 0)))).toBe("t:2026-12-09T00:00:00.000Z");
  });
});

describe("scheduleRecurringJob", () => {
  it("records the current slot's PENDING job, from database time, through now → hasUnfinished → ensureScheduled", async () => {
    const store = storeAt("2026-12-09T10:00:44.000Z");
    expect(await scheduleRecurringJob(store, SWEEP)).toEqual({ status: "created", type: SWEEP.type, dedupeKey: "assessment.time_sweep:2026-12-09T10:00:30.000Z" });
    expect(store.calls).toEqual(["now", "hasUnfinished", "ensureScheduled"]);
    const [row] = sweepRows(store);
    expect(row).toMatchObject({ type: SWEEP.type, status: "PENDING", maxAttempts: 3, attempts: 0, dedupeKey: "assessment.time_sweep:2026-12-09T10:00:30.000Z" });
  });

  it("uses the database clock, never the application clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at("2031-01-01T00:00:13.000Z")); // the application clock is far off
    const store = storeAt("2026-12-09T10:00:44.000Z");
    const outcome = await scheduleRecurringJob(store, SWEEP);
    expect(outcome.dedupeKey).toBe("assessment.time_sweep:2026-12-09T10:00:30.000Z");
  });

  it("records nothing while an earlier sweep is PENDING (due or waiting for a retry)", async () => {
    for (const runAt of [Date.parse("2026-12-09T10:00:00.000Z"), Date.parse("2026-12-09T10:05:00.000Z")]) {
      const store = storeAt("2026-12-09T10:01:10.000Z");
      store.add({ id: "earlier", type: SWEEP.type, status: "PENDING", runAt, dedupeKey: "assessment.time_sweep:2026-12-09T10:00:00.000Z" });
      expect(await scheduleRecurringJob(store, SWEEP)).toEqual({ status: "skipped_unfinished", type: SWEEP.type, dedupeKey: "assessment.time_sweep:2026-12-09T10:01:00.000Z" });
      expect(store.calls).not.toContain("ensureScheduled");
      expect(sweepRows(store)).toHaveLength(1);
    }
  });

  it("records nothing while an earlier sweep is RUNNING, even with an expired lease not yet recovered", async () => {
    const store = storeAt("2026-12-09T10:01:10.000Z");
    store.add({ id: "earlier", type: SWEEP.type, status: "RUNNING", attempts: 1, leaseOwner: "w#1", leaseExpiresAt: Date.parse("2026-12-09T10:00:40.000Z") });
    expect((await scheduleRecurringJob(store, SWEEP)).status).toBe("skipped_unfinished");
    expect(sweepRows(store)).toHaveLength(1);
  });

  it.each(["SUCCEEDED", "DEAD"] as const)("schedules the next slot once the earlier sweep is %s", async (status) => {
    const store = storeAt("2026-12-09T10:01:10.000Z");
    store.add({ id: "earlier", type: SWEEP.type, status, attempts: 1, dedupeKey: "assessment.time_sweep:2026-12-09T10:00:00.000Z" });
    expect(await scheduleRecurringJob(store, SWEEP)).toEqual({ status: "created", type: SWEEP.type, dedupeKey: "assessment.time_sweep:2026-12-09T10:01:00.000Z" });
    expect(sweepRows(store).map((r) => r.status).sort()).toEqual(["PENDING", status].sort());
  });

  it("reports 'exists' when this slot's job already finished in the same slot (no second job)", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    expect((await scheduleRecurringJob(store, SWEEP)).status).toBe("created");
    const [first] = sweepRows(store);
    first.status = "SUCCEEDED";
    store.advance(20_000); // still 10:00:30 – 10:00:59.999
    expect((await scheduleRecurringJob(store, SWEEP)).status).toBe("exists");
    expect(sweepRows(store)).toHaveLength(1);
  });

  it("is not blocked by unfinished jobs of other types", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    store.add({ id: "mail", type: "outbox.drain", status: "RUNNING" });
    expect((await scheduleRecurringJob(store, SWEEP)).status).toBe("created");
  });

  it("surfaces a database error from any step and records nothing", async () => {
    for (const method of ["now", "hasUnfinished", "ensureScheduled"] as const) {
      const store = storeAt("2026-12-09T10:00:31.000Z");
      store.failNext.set(method, 1);
      await expect(scheduleRecurringJob(store, SWEEP), method).rejects.toThrow(`simulated database error in ${method}`);
      expect(sweepRows(store), method).toHaveLength(0);
    }
  });
});

describe("RecurringScheduler", () => {
  it("over several slots: one job per slot, nothing while one is unfinished, no catch-up of missed slots", async () => {
    const store = storeAt("2026-12-09T10:00:00.000Z");
    const { s, logs } = scheduler(store);
    expect((await s.runOnce())[0].status).toBe("created"); // slot 10:00:00
    store.advance(5_000);
    expect((await s.runOnce())[0].status).toBe("skipped_unfinished"); // same slot, job still PENDING
    store.advance(30_000); // 10:00:35 — slot 10:00:30, but the 10:00:00 job hasn't run yet
    expect((await s.runOnce())[0].status).toBe("skipped_unfinished");
    for (const r of sweepRows(store)) r.status = "SUCCEEDED";
    store.advance(120_000); // 10:02:35 — the slots 10:01:00 … 10:02:00 had no job: they are not made up
    expect(await s.runOnce()).toEqual([{ status: "created", type: SWEEP.type, dedupeKey: "assessment.time_sweep:2026-12-09T10:02:30.000Z" }]);
    expect(sweepRows(store).map((r) => r.dedupeKey)).toEqual(["assessment.time_sweep:2026-12-09T10:00:00.000Z", "assessment.time_sweep:2026-12-09T10:02:30.000Z"]);
    expect(logs.filter((l) => l.evt === "job_scheduled")).toHaveLength(2);
  });

  it("concurrent schedulers (several workers) in one slot record exactly one job", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    const schedulers = Array.from({ length: 6 }, () => scheduler(store).s);
    const results = (await Promise.all(schedulers.map((s) => s.runOnce()))).flat();
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(results.every((r) => r.status === "created" || r.status === "exists")).toBe(true);
    expect(results.filter((r) => r.status === "exists")).toHaveLength(5);
    expect(sweepRows(store)).toHaveLength(1);
  });

  it("a failed pass is reported and logged safely, and the next pass schedules", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    const { s, logs } = scheduler(store);
    store.failNext.set("ensureScheduled", 1);
    expect(await s.runOnce()).toEqual([{ status: "failed", type: SWEEP.type, error: "Error" }]);
    expect(sweepRows(store)).toHaveLength(0);
    const failure = logs.find((l) => l.evt === "job_schedule_failed")!;
    expect(failure).toEqual({ evt: "job_schedule_failed", level: "warn", type: SWEEP.type, error: "Error" });
    expect(JSON.stringify(logs)).not.toContain("simulated database error"); // class name only, never the message
    expect((await s.runOnce())[0].status).toBe("created");
    expect(sweepRows(store)).toHaveLength(1);
  });

  it("a failing database clock read is a failed pass too, not a success", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    const { s } = scheduler(store);
    store.failNext.set("now", 1);
    expect((await s.runOnce())[0].status).toBe("failed");
    expect((await s.runOnce())[0].status).toBe("created");
  });

  it("one job type failing does not stop the others in the same pass", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    const other: RecurringJob = { type: "t.other", periodMs: 60_000, maxAttempts: 3 };
    const { s } = scheduler(store, [SWEEP, other]);
    store.failNext.set("hasUnfinished", 1); // the first job's check fails
    expect((await s.runOnce()).map((r) => [r.type, r.status])).toEqual([
      [SWEEP.type, "failed"],
      ["t.other", "created"],
    ]);
  });

  it("start() passes at once and then every checkEveryMs (5 s by default); stop() ends the loop", async () => {
    const store = storeAt("2026-12-09T10:00:31.000Z");
    const waits: number[] = [];
    let passes = 0;
    const s = new RecurringScheduler({
      store,
      jobs: [SWEEP],
      log: () => {},
      sleep: async (ms) => {
        waits.push(ms);
        passes++;
        store.advance(ms);
        await new Promise((r) => setTimeout(r, 0));
      },
    });
    s.start();
    s.start(); // a second start is ignored
    while (passes < 8) await new Promise((r) => setTimeout(r, 0));
    await s.stop();
    const after = passes;
    await new Promise((r) => setTimeout(r, 5));
    expect(passes).toBe(after); // no pass after stop
    expect(waits.every((w) => w === SCHEDULER_DEFAULTS.checkEveryMs)).toBe(true);
    expect(sweepRows(store)).toHaveLength(1); // the first job is never run here, so nothing more is recorded
    await s.stop(); // idempotent
  });

  it("rejects a duplicate job type, an invalid period or an invalid check interval", () => {
    const store = new FakeJobStore();
    expect(() => new RecurringScheduler({ store, jobs: [SWEEP, SWEEP] })).toThrow(/twice/);
    expect(() => new RecurringScheduler({ store, jobs: [{ ...SWEEP, periodMs: 500 }] })).toThrow(RangeError);
    expect(() => new RecurringScheduler({ store, jobs: [SWEEP], checkEveryMs: 50 })).toThrow(RangeError);
  });
});
