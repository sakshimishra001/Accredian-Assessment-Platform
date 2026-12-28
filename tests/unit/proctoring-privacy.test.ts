import { testDatabaseUrl } from "../support/test-database-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * WP7 proctoring privacy, without a database:
 *  - consent: a proctored exam starts only with agreement to the current notice version;
 *  - retention: snapshots of attempts that ended at least EVIDENCE_RETENTION_HOURS ago are deleted
 *    (stored image first, then row); recent or running attempts' snapshots are kept; a storage
 *    failure keeps the row for the next run; the audit records counts only;
 *  - the purge job: registered with the worker, runs every 15 minutes, uses the claim's database time.
 * The database's own filtering (attempt end time <= cut-off) is checked through the where clause the
 * service builds; the MySQL run is in the deferred integration tests.
 */

type Evidence = { id: string; storagePath: string; storageDriver: string; capturedAt: Date; endedAt: Date | null };
const rows = new Map<string, Evidence>();
const audits: Record<string, unknown>[] = [];
const stored = new Map<string, Set<string>>(); // driver -> keys
const failingKeys = new Set<string>();
const wheres: unknown[] = [];

function ended(where: { attempt?: { OR?: Array<Record<string, { lte: Date }>> } }, row: Evidence): boolean {
  const cutoff = where.attempt?.OR?.[0]?.submittedAt?.lte ?? where.attempt?.OR?.[1]?.terminatedAt?.lte;
  return !!cutoff && !!row.endedAt && row.endedAt.getTime() <= cutoff.getTime();
}

const fakeDb = {
  proctoringEvidence: {
    findMany: async ({ where, take }: { where: { attempt?: never; id?: { notIn: string[] } }; take: number }) => {
      wheres.push(where);
      return [...rows.values()]
        .filter((r) => ended(where, r) && !(where.id?.notIn ?? []).includes(r.id))
        .sort((a, b) => a.capturedAt.getTime() - b.capturedAt.getTime())
        .slice(0, take)
        .map(({ id, storagePath, storageDriver }) => ({ id, storagePath, storageDriver }));
    },
    deleteMany: async ({ where }: { where: { id: string } }) => ({ count: rows.delete(where.id) ? 1 : 0 }),
  },
  auditLog: { createMany: async ({ data }: { data: Record<string, unknown>[] }) => void audits.push(...data) },
};

vi.mock("@/server/db", () => ({ db: fakeDb }));
vi.mock("@/server/storage", () => ({
  evidenceStorage: () => {
    throw new Error("not used");
  },
  newEvidenceKey: () => "unused",
  evidenceStorageFor: (driver: string) => {
    if (driver === "unknown") throw new Error("Evidence storage driver not configured.");
    return {
      name: driver,
      delete: async (key: string) => {
        if (failingKeys.has(key)) throw Object.assign(new Error("storage down"), { name: "StorageError" });
        stored.get(driver)?.delete(key);
      },
    };
  },
}));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // a MySQL URL; nothing connects

const { purgeExpiredEvidence } = await import("@/server/services/proctoring-evidence");
const { consentProblem, CONSENT_REQUIRED, CONSENT_OUTDATED } = await import("@/server/services/attempts");
const { PROCTORING_NOTICE_VERSION, PROCTORING_NOTICE } = await import("@/lib/proctoring/privacy-notice");
const { proctoringEvidencePurgeHandler } = await import("@/server/jobs/handlers/proctoring-evidence-purge");
const { PROCTORING_EVIDENCE_PURGE } = await import("@/server/jobs/scheduler");

const NOW = new Date("2026-12-28T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

function add(id: string, endedAt: Date | null, driver = "gcs", captured = hoursAgo(30)) {
  const key = `proctoring/assessment/a/attempt/t/camera/${id}.jpg`;
  rows.set(id, { id, storagePath: key, storageDriver: driver, capturedAt: captured, endedAt });
  if (!stored.has(driver)) stored.set(driver, new Set());
  stored.get(driver)!.add(key);
  return key;
}

beforeEach(() => {
  rows.clear();
  audits.length = 0;
  stored.clear();
  failingKeys.clear();
  wheres.length = 0;
});

describe("proctoring consent (WP7)", () => {
  it("is not needed for an exam that isn't proctored", () => {
    expect(consentProblem(false, null)).toBeNull();
  });

  it("is required for a proctored exam", () => {
    expect(consentProblem(true, null)).toBe(CONSENT_REQUIRED);
  });

  it("must be for the current notice version", () => {
    expect(consentProblem(true, { noticeVersion: "2020-01-01" })).toBe(CONSENT_OUTDATED);
    expect(consentProblem(true, { noticeVersion: PROCTORING_NOTICE_VERSION })).toBeNull();
  });

  it("tells a learner who declines whom to contact", () => {
    expect(CONSENT_REQUIRED).toMatch(/coordinator/);
  });

  it("states the 24-hour snapshot retention in the notice", () => {
    expect(PROCTORING_NOTICE.flatMap((s) => s.paragraphs).join(" ")).toMatch(/deleted automatically 24 hours after your attempt ends/);
  });
});

describe("purgeExpiredEvidence (WP7)", () => {
  it("deletes the image and row of snapshots whose attempt ended at least 24 hours ago", async () => {
    const oldKey = add("old", hoursAgo(25));
    const edgeKey = add("edge", hoursAgo(24));
    add("recent", hoursAgo(23));
    add("running", null);

    const r = await purgeExpiredEvidence(NOW, 24, { log: () => {} });

    expect(r).toEqual({ deleted: 2, failed: 0, stoppedEarly: false });
    expect([...rows.keys()].sort()).toEqual(["recent", "running"]);
    expect(stored.get("gcs")!.has(oldKey)).toBe(false);
    expect(stored.get("gcs")!.has(edgeKey)).toBe(false);
    expect(stored.get("gcs")!.size).toBe(2);
  });

  it("selects by the attempt's submitted or terminated time against now minus the retention", async () => {
    await purgeExpiredEvidence(NOW, 24, { log: () => {} });
    expect(wheres[0]).toEqual({ attempt: { OR: [{ submittedAt: { lte: hoursAgo(24) } }, { terminatedAt: { lte: hoursAgo(24) } }] } });
  });

  it("keeps the row when the image can't be deleted, and retries it on the next run", async () => {
    const bad = add("bad", hoursAgo(48));
    add("good", hoursAgo(48));
    failingKeys.add(bad);
    const logs: Record<string, unknown>[] = [];

    const r = await purgeExpiredEvidence(NOW, 24, { log: (e) => logs.push(e) });
    expect(r).toEqual({ deleted: 1, failed: 1, stoppedEarly: false });
    expect([...rows.keys()]).toEqual(["bad"]);
    expect(logs).toEqual([{ evt: "proctoring.evidence_purge_failed", evidenceId: "bad", driver: "gcs", error: "StorageError" }]);
    expect(JSON.stringify(logs)).not.toContain(bad);

    failingKeys.clear();
    expect(await purgeExpiredEvidence(NOW, 24, { log: () => {} })).toEqual({ deleted: 1, failed: 0, stoppedEarly: false });
    expect(rows.size).toBe(0);
  });

  it("treats a storage driver that isn't configured as a failure, not as deleted", async () => {
    add("lost", hoursAgo(48), "unknown");
    const r = await purgeExpiredEvidence(NOW, 24, { log: () => {} });
    expect(r).toEqual({ deleted: 0, failed: 1, stoppedEarly: false });
    expect(rows.has("lost")).toBe(true);
  });

  it("works through more snapshots than one batch", async () => {
    for (let i = 0; i < 7; i++) add(`e${i}`, hoursAgo(30), "gcs", new Date(hoursAgo(40).getTime() + i));
    const r = await purgeExpiredEvidence(NOW, 24, { batchSize: 3, log: () => {} });
    expect(r.deleted).toBe(7);
    expect(rows.size).toBe(0);
  });

  it("stops between snapshots when asked, and the next run continues", async () => {
    for (let i = 0; i < 4; i++) add(`e${i}`, hoursAgo(30), "gcs", new Date(hoursAgo(40).getTime() + i));
    let calls = 0;
    const r = await purgeExpiredEvidence(NOW, 24, { shouldStop: () => ++calls > 2, log: () => {} });
    expect(r).toEqual({ deleted: 2, failed: 0, stoppedEarly: true });
    expect(await purgeExpiredEvidence(NOW, 24, { log: () => {} })).toMatchObject({ deleted: 2, stoppedEarly: false });
  });

  it("is idempotent: a second run finds nothing and writes no audit", async () => {
    add("old", hoursAgo(30));
    await purgeExpiredEvidence(NOW, 24, { log: () => {} });
    expect(audits).toHaveLength(1);
    expect(await purgeExpiredEvidence(NOW, 24, { log: () => {} })).toEqual({ deleted: 0, failed: 0, stoppedEarly: false });
    expect(audits).toHaveLength(1);
  });

  it("audits counts only: no keys, names or images", async () => {
    const key = add("old", hoursAgo(30));
    await purgeExpiredEvidence(NOW, 24, { log: () => {} });
    expect(audits[0]).toMatchObject({
      actorId: null,
      action: "proctoring.evidence_purged",
      entityType: "ProctoringEvidence",
      metadata: { deleted: 1, failed: 0, retentionHours: 24, endedBefore: hoursAgo(24).toISOString(), stoppedEarly: false },
    });
    expect(JSON.stringify(audits)).not.toContain(key);
  });

  it("honours a different retention period", async () => {
    add("a", hoursAgo(50));
    add("b", hoursAgo(70));
    expect((await purgeExpiredEvidence(NOW, 72, { log: () => {} })).deleted).toBe(0);
    expect((await purgeExpiredEvidence(NOW, 48, { log: () => {} })).deleted).toBe(2);
  });
});

describe("proctoring.evidence_purge job (WP7)", () => {
  it("runs every 15 minutes as a tick job", () => {
    expect(PROCTORING_EVIDENCE_PURGE.periodMs).toBe(15 * 60_000);
    const h = proctoringEvidencePurgeHandler({ services: async () => ({ purge: async () => ({ deleted: 0, failed: 0, stoppedEarly: false }) }) });
    expect(h.type).toBe("proctoring.evidence_purge");
    expect(h.retry).toEqual({ kind: "tick", periodMs: 15 * 60_000 });
  });

  it("purges with the claim's database time and logs the counts", async () => {
    const seen: Date[] = [];
    const logs: Record<string, unknown>[] = [];
    const h = proctoringEvidencePurgeHandler({
      services: async () => ({
        purge: async (now) => {
          seen.push(now);
          return { deleted: 3, failed: 1, stoppedEarly: false };
        },
      }),
      log: (e) => logs.push(e as Record<string, unknown>),
    });
    const controller = new AbortController();
    await h.run({ job: { id: "j1" } as never, now: NOW, signal: controller.signal, throwIfInterrupted: () => {} });
    expect(seen).toEqual([NOW]);
    expect(logs).toEqual([{ evt: "proctoring.evidence_purge", jobId: "j1", now: NOW.toISOString(), deleted: 3, failed: 1, stoppedEarly: false }]);
  });

  it("asks the purge to stop once the runner interrupts", async () => {
    const controller = new AbortController();
    let stopNow: (() => boolean) | null = null;
    const h = proctoringEvidencePurgeHandler({
      services: async () => ({
        purge: async (_now, shouldStop) => {
          stopNow = shouldStop;
          return { deleted: 0, failed: 0, stoppedEarly: false };
        },
      }),
    });
    await h.run({ job: { id: "j2" } as never, now: NOW, signal: controller.signal, throwIfInterrupted: () => {} });
    expect(stopNow!()).toBe(false);
    controller.abort();
    expect(stopNow!()).toBe(true);
  });
});
