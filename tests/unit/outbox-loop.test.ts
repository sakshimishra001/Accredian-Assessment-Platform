import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { DeliveryRun } from "@/server/email/outbox";
import { OUTBOX_SHUTDOWN_GRACE_MS, OutboxLoop } from "@/server/email/outbox-loop";
import { installShutdownSignals, type JobLogEntry, type StopResult } from "@/server/jobs/runner";

/* The outbox worker's stoppable loop, and the jobs worker's signal handling driving it. */

const EMPTY: DeliveryRun = { claimed: 0, sent: 0, notDelivered: 0, retrying: 0, failed: 0, handedBack: 0, leaseLost: 0 };

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(overrides: { graceMs?: number; pollMs?: number } = {}) {
  const logs: JobLogEntry[] = [];
  const signals: AbortSignal[] = [];
  let gate = deferred<DeliveryRun>();
  const pass = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return gate.promise;
  });
  const loop = new OutboxLoop({ pass, pollMs: overrides.pollMs ?? 60_000, graceMs: overrides.graceMs ?? 2_000, log: (e) => void logs.push(e) });
  return {
    loop,
    pass,
    logs,
    signals,
    finishPass: (run: DeliveryRun = EMPTY) => {
      const g = gate;
      gate = deferred<DeliveryRun>();
      g.resolve(run);
    },
  };
}

describe("OutboxLoop", () => {
  it("uses the jobs worker's 8 s grace by default", () => {
    expect(OUTBOX_SHUTDOWN_GRACE_MS).toBe(8_000);
  });

  it("stop during the poll sleep: the sleep is interrupted at once and no further pass starts", async () => {
    const { loop, pass, finishPass, logs } = setup({ pollMs: 60_000 });
    const running = loop.start();
    finishPass(); // first pass done; the loop now sleeps 60 s
    await new Promise((r) => setTimeout(r, 10)); // let it reach the sleep
    const started = Date.now();
    expect(await loop.stop()).toEqual({ settled: 0, abandoned: 0 });
    await running; // the loop ended without waiting out the 60 s sleep
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(logs.map((l) => l.evt)).toEqual(["worker.stopping", "worker.stopped"]);
  });

  it("stop during an active pass: the pass is told to stop (signal) and allowed to finish; no new pass starts", async () => {
    const { loop, pass, finishPass, signals } = setup();
    void loop.start();
    await vi.waitFor(() => expect(pass).toHaveBeenCalledTimes(1));
    const stopping = loop.stop();
    expect(loop.isStopping).toBe(true);
    expect(signals[0].aborted).toBe(true); // deliverPendingEmails starts nothing new and hands back the rest
    let done = false;
    void stopping.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false); // waits for the active email
    finishPass({ ...EMPTY, claimed: 3, sent: 1, handedBack: 2 });
    expect(await stopping).toEqual({ settled: 1, abandoned: 0 });
    await new Promise((r) => setTimeout(r, 20));
    expect(pass).toHaveBeenCalledTimes(1);
  });

  it("a pass that outlasts the grace period is reported abandoned", async () => {
    const { loop, pass, logs } = setup({ graceMs: 50 });
    void loop.start();
    await vi.waitFor(() => expect(pass).toHaveBeenCalledTimes(1));
    expect(await loop.stop()).toEqual({ settled: 0, abandoned: 1 });
    expect(logs.find((l) => l.evt === "outbox.pass_abandoned")).toMatchObject({ level: "warn", cause: "shutdown_grace_exceeded" });
  });

  it("runOnce after stop does nothing; a second stop() reports without waiting again", async () => {
    const { loop, pass } = setup();
    await loop.stop();
    expect(await loop.runOnce()).toBeNull();
    expect(pass).not.toHaveBeenCalled();
    expect(await loop.stop()).toEqual({ settled: 0, abandoned: 0 });
  });

  it("a failing pass in continuous mode is logged and the loop carries on", async () => {
    const logs: JobLogEntry[] = [];
    let calls = 0;
    const loop = new OutboxLoop({
      pollMs: 1,
      log: (e) => void logs.push(e),
      pass: async () => {
        calls++;
        if (calls === 1) throw new Error("database unavailable");
        return EMPTY;
      },
    });
    void loop.start();
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    await loop.stop();
    expect(logs[0]).toMatchObject({ evt: "outbox.pass_failed", level: "error", errorName: "Error" });
  });
});

describe("installShutdownSignals (the jobs worker's) with the outbox loop", () => {
  it("first SIGTERM: graceful stop, then onStopped; a second signal exits 1 at once", async () => {
    const { loop, pass, finishPass } = setup();
    const target = new EventEmitter();
    const exit = vi.fn();
    const stopped = deferred<StopResult>();
    const remove = installShutdownSignals(loop, { onStopped: stopped.resolve, exit, target: target as unknown as NodeJS.Process, log: () => {} });
    void loop.start();
    await vi.waitFor(() => expect(pass).toHaveBeenCalledTimes(1));

    target.emit("SIGTERM", "SIGTERM");
    expect(loop.isStopping).toBe(true);
    target.emit("SIGINT", "SIGINT"); // impatient second signal
    expect(exit).toHaveBeenCalledWith(1);

    finishPass();
    expect(await stopped.promise).toEqual({ settled: 1, abandoned: 0 });
    remove();
  });

  it("SIGINT alone is a graceful stop too", async () => {
    const { loop } = setup();
    const target = new EventEmitter();
    const exit = vi.fn();
    const stopped = deferred<StopResult>();
    installShutdownSignals(loop, { onStopped: stopped.resolve, exit, target: target as unknown as NodeJS.Process, log: () => {} });
    target.emit("SIGINT", "SIGINT");
    expect(await stopped.promise).toEqual({ settled: 0, abandoned: 0 });
    expect(exit).not.toHaveBeenCalled();
  });
});
