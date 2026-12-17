/**
 * Task 3.1c: the exam-content cache wired into loadExamContent (services/attempts.ts), against a
 * stand-in transaction that records its queries. Memory mode (default) must query exactly as before;
 * REDIS_DRIVER=upstash runs the REAL @upstash/redis client against the fake Upstash REST API.
 * No Upstash account or network.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { FAKE_UPSTASH_TOKEN, FAKE_UPSTASH_URL, fakeUpstashRest } from "../support/fake-upstash-rest";
import { testDatabaseUrl } from "../support/test-database-env";

vi.mock("@/server/db", () => ({ db: {} }));

type Select = Record<string, unknown>;
const UPDATED = new Date("2026-12-04T10:00:00.000Z");
const PAPER_UPDATED = new Date("2026-12-03T09:00:00.000Z");
const dec = (n: number) => new Prisma.Decimal(n);
const questionRows = () => ["q1", "q2", "q3", "q4"].map((id, i) => ({
  id,
  marks: dec(1 + i),
  negativeMarks: dec(0.25),
  snapshot: { type: "MCQ_SINGLE", text: `Question ${id}`, options: [{ id: `${id}-a`, text: "A" }, { id: `${id}-b`, text: "B" }, { id: `${id}-c`, text: "C" }] },
  paperQuestion: null,
}));
let header: Record<string, unknown>;
const queries: Select[] = [];
const tx = {
  assessment: {
    findUniqueOrThrow: async ({ select }: { select: Select }) => {
      queries.push(select);
      const row: Record<string, unknown> = {};
      for (const k of Object.keys(select)) if (k !== "questions") row[k] = header[k];
      if (select.questions) row.questions = questionRows();
      return row;
    },
  },
};

let warn: MockInstance<typeof console.warn>;
beforeEach(async () => {
  vi.resetModules();
  // The caches live on globalThis (survive resetModules): start every test with none.
  (await import("@/server/services/exam-content-cache")).resetExamContentCacheForTests();
  // A placeholder, as in the other unit tests: the database is mocked, nothing connects.
  vi.stubEnv("DATABASE_URL", testDatabaseUrl());
  vi.stubEnv("EXAM_OPTION_TOKEN_SECRET", "7e57".repeat(16));
  queries.length = 0;
  header = { id: "exam-1", name: "Exam", status: "ACTIVE", updatedAt: UPDATED, paper: { updatedAt: PAPER_UPDATED }, negativeMarking: true, randomizeQuestions: true, randomizeOptions: true };
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function load(attemptId: string | null) {
  const { loadExamContent } = await import("@/server/services/attempts");
  // The stand-in only implements what loadExamContent uses.
  return loadExamContent(tx as unknown as Parameters<typeof loadExamContent>[0], "exam-1", attemptId);
}


function useRedis() {
  vi.stubEnv("REDIS_DRIVER", "upstash");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", FAKE_UPSTASH_URL);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", FAKE_UPSTASH_TOKEN);
  const rest = fakeUpstashRest(() => Date.now());
  vi.stubGlobal("fetch", rest.fetchStub);
  return rest;
}

describe("loadExamContent — memory mode (default): per-process exam-content cache", () => {
  const questionsLoads = () => queries.filter((q) => "questions" in q).length;
  /** The content as built straight from the database for this attempt (an empty cache). */
  async function uncached(attemptId: string) {
    (await import("@/server/services/exam-content-cache")).resetExamContentCacheForTests();
    const r = await load(attemptId);
    (await import("@/server/services/exam-content-cache")).resetExamContentCacheForTests();
    return r;
  }

  it("miss then hit: the questions are read once; the settings (header) every time; no Redis", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const first = await load("att-1");
    const second = await load("att-1");
    expect(queries.map((q) => "questions" in q)).toEqual([false, true, false]); // header, questions, header
    expect(second.sections).toEqual(first.sections);
    header.name = "Renamed"; // a setting: never cached
    header.durationMinutes = 90;
    const third = await load("att-1");
    expect(third.assessment.name).toBe("Renamed");
    expect(third.assessment.durationMinutes).toBe(90);
    expect(questionsLoads()).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a DRAFT assessment is never cached", async () => {
    header.status = "DRAFT";
    await load(null);
    await load(null);
    await load("att-1");
    expect(questionsLoads()).toBe(3);
  });

  it("a new assessment version (updatedAt: republish, edit) or paper version is re-read, never served stale", async () => {
    await load(null);
    await load(null);
    expect(questionsLoads()).toBe(1);
    header.updatedAt = new Date(UPDATED.getTime() + 1); // e.g. unpublished, changed, republished
    await load(null);
    expect(questionsLoads()).toBe(2);
    header.paper = { updatedAt: new Date(PAPER_UPDATED.getTime() + 1) };
    await load(null);
    expect(questionsLoads()).toBe(3);
    header.paper = null; // manual (paperless) assessment
    await load(null);
    await load(null);
    expect(questionsLoads()).toBe(4);
  });

  it("per-attempt order and option tokens are exactly as without the cache; learners never see each other's", async () => {
    const plainA = await uncached("att-A");
    const plainB = await uncached("att-B");
    await load("att-warm"); // fills the cache
    const viaA = await load("att-A");
    const viaB = await load("att-B");
    expect(viaA.sections).toEqual(plainA.sections);
    expect(viaB.sections).toEqual(plainB.sections);
    const tokens = (r: typeof viaA) => r.sections.flatMap((s) => s.items).flatMap((q) => (q.kind === "question" ? q.options.map((o) => o.id) : []));
    const a = new Set(tokens(viaA));
    expect(tokens(viaB).some((t) => a.has(t))).toBe(false); // option tokens are per attempt
    expect(questionsLoads()).toBe(3); // 2 uncached references + 1 cache fill
  });

  it("what a caller does to its copy never reaches the cache or another learner", async () => {
    const first = await load(null);
    const reference = structuredClone(first.sections);
    first.sections[0].items.reverse();
    first.sections[0].title = "changed";
    expect((await load(null)).sections).toEqual(reference);
  });

  it("concurrent learners: one database load for all, each gets its own correct content", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `att-${i}`);
    const expected = new Map<string, unknown>();
    for (const id of ids.slice(0, 5)) expected.set(id, (await uncached(id)).sections);
    queries.length = 0;
    const results = await Promise.all(ids.map((id) => load(id)));
    expect(questionsLoads()).toBe(1);
    for (const [i, id] of ids.entries()) if (expected.has(id)) expect(results[i].sections).toEqual(expected.get(id));
    expect(new Set(results.map((r) => JSON.stringify(r.sections))).size).toBe(ids.length); // per-attempt tokens: all distinct
  });

  it("if the shared load fails, waiting callers load for themselves (the failure isn't multiplied)", async () => {
    const real = tx.assessment.findUniqueOrThrow;
    let failNext = true;
    tx.assessment.findUniqueOrThrow = async (args: { select: Select }) => {
      if (args.select.questions && failNext) {
        failNext = false;
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("database down");
      }
      return real(args);
    };
    try {
      const results = await Promise.allSettled(["att-1", "att-2", "att-3"].map((id) => load(id)));
      expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
      await load("att-4");
      expect(questionsLoads()).toBeLessThanOrEqual(4); // the failed one + at most one per waiter; then cached
    } finally {
      tx.assessment.findUniqueOrThrow = real;
    }
  });

  it("content larger than the size limit isn't kept in memory (loaded each time, still correct)", async () => {
    const { EXAM_CONTENT_MAX_BYTES } = await import("@/server/services/exam-content-cache");
    const real = tx.assessment.findUniqueOrThrow;
    tx.assessment.findUniqueOrThrow = async (args: { select: Select }) => {
      const row = (await real(args)) as { questions?: ReturnType<typeof questionRows> };
      if (row.questions) for (const q of row.questions) q.snapshot.text = "x".repeat(EXAM_CONTENT_MAX_BYTES / 2);
      return row;
    };
    try {
      await load(null);
      const again = await load(null);
      expect(questionsLoads()).toBe(2);
      expect(again.sections[0].items).toHaveLength(4);
    } finally {
      tx.assessment.findUniqueOrThrow = real;
    }
  });

  it("the memory cache holds at most MEMORY_MAX_ASSESSMENTS assessments", async () => {
    const { MEMORY_MAX_ASSESSMENTS } = await import("@/server/services/exam-content-cache");
    for (let i = 0; i <= MEMORY_MAX_ASSESSMENTS; i++) {
      header.updatedAt = new Date(UPDATED.getTime() + i); // a distinct key each
      await load(null);
    }
    header.updatedAt = new Date(UPDATED.getTime()); // the oldest: evicted
    await load(null);
    header.updatedAt = new Date(UPDATED.getTime() + MEMORY_MAX_ASSESSMENTS); // the newest: kept
    await load(null);
    expect(questionsLoads()).toBe(MEMORY_MAX_ASSESSMENTS + 2);
  });
});

describe("loadExamContent — REDIS_DRIVER=upstash", () => {
  it("content is read from the database once, then from Redis; settings are read fresh every time", async () => {
    const rest = useRedis();
    const first = await load(null);
    const second = await load(null);
    expect(second.sections).toEqual(first.sections);
    expect(queries.map((q) => "questions" in q)).toEqual([false, true, false]); // header, questions, header
    expect(rest.requests.some((r) => JSON.stringify(r.body).includes("cache:v1:exam-content:exam-1:"))).toBe(true);
    header.name = "Renamed"; // a setting: not part of the cached content
    expect((await load(null)).assessment.name).toBe("Renamed");
  });

  it("per-attempt order and option tokens are the same as without the cache, and never reach Redis", async () => {
    const plain = await load("att-7"); // memory mode
    vi.resetModules();
    vi.unstubAllGlobals();
    const rest = useRedis();
    await load("att-other"); // fills the cache
    const viaCache = await load("att-7");
    expect(viaCache.sections).toEqual(plain.sections);
    const stored = JSON.stringify([...rest.requests.map((r) => r.body)]);
    for (const q of viaCache.sections.flatMap((s) => s.items)) if (q.kind === "question") for (const o of q.options) expect(stored).not.toContain(o.id);
  });

  it("the paper's updatedAt is part of the key: a paper change is re-read; a manual (paperless) assessment works too", async () => {
    const rest = useRedis();
    await load(null);
    await load(null);
    header.paper = { updatedAt: new Date(PAPER_UPDATED.getTime() + 1) };
    await load(null);
    expect(queries.filter((q) => "questions" in q)).toHaveLength(2);
    header.paper = null;
    await load(null);
    await load(null);
    expect(queries.filter((q) => "questions" in q)).toHaveLength(3);
    expect(rest.requests.some((r) => JSON.stringify(r.body).includes(`exam-1:${UPDATED.getTime()}:none`))).toBe(true);
  });

  it("a DRAFT assessment is never cached", async () => {
    const rest = useRedis();
    header.status = "DRAFT";
    await load(null);
    await load(null);
    expect(queries.filter((q) => "questions" in q)).toHaveLength(2);
    expect(rest.requests).toHaveLength(0);
  });

  it("Redis failing: the database path, same content", async () => {
    const plain = await load("att-3");
    vi.resetModules();
    vi.unstubAllGlobals();
    const rest = useRedis();
    rest.fail.always = "http500";
    expect((await load("att-3")).sections).toEqual(plain.sections);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('"store":"cache"'))).toBe(true);
  });
});
