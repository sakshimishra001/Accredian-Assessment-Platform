import "server-only";
import { z } from "zod";
import { AssessmentStatus, QuestionGroupType, QuestionType, ResponseType } from "@/generated/prisma/enums";
import { cached, createMemoryCache, createRedisCache, type AsyncCache } from "../cache";
import { getRedis } from "../redis";
import { logRedisFailure, redisEnabled } from "../redis/resilience";
import type { ExamGroup, ExamQuestion, ExamSection } from "./attempts";

/*
 * Cache of an assessment's learner-facing exam content: shared by every instance in Redis
 * (REDIS_DRIVER=upstash), otherwise per server process in memory (the default memory mode, or when the
 * Redis client can't be created). In memory, each process has its own copy: nothing is shared between
 * instances, so each instance loads an exam's content once per version and keeps it up to 6 h (at most
 * MEMORY_MAX_ASSESSMENTS assessments). Correctness never depends on sharing — the key is versioned.
 * Concurrent requests in one process for the same version share one database load (single-flight), so
 * a class pressing Start together loads the content once, not once per learner.
 *
 * What is cached — and what never is:
 * - Only the sections and their questions in PAPER order (texts, options without answers, marks,
 *   materials metadata): derived data, rebuilt from MySQL on any miss.
 * - Never a DRAFT assessment (its questions may still change).
 * - Never the assessment's own settings, status, times or pause (read fresh on every request), nor
 *   anything about an attempt: per-attempt question / option order and option tokens are applied to
 *   a private copy after reading, and answers, attempts, deadlines and results are never cached.
 * Versioning (the key): <assessmentId>:<assessment.updatedAt>:<paper.updatedAt | "none">.
 * - The assessment's questions, their order, marks and paper can only change while it is a DRAFT
 *   (lockDraft / isFieldEditable), and leaving DRAFT sets a new, strictly later updatedAt explicitly
 *   (assessments.ts applyTransition) — so every non-DRAFT period has its own key.
 * - The paper's sections, groups, response settings and materials are read through the paper. A
 *   paper can only be edited while no assessment uses it, and every edit updates the paper row
 *   (touch / addMaterial / removeMaterial / import). The paper's updatedAt is in the key too, so even
 *   an edit racing the attach of the paper (the in-use check doesn't lock) gets a new key.
 * Old entries expire after 6 h. Anything read back is validated (schema below); anything wrong, any
 * Redis failure, or content larger than 1 MB means the database path.
 * Evidence and regression tests: docs/implementation/redis/REDIS_STORES.md, tests/integration/exam-content-versioning.test.ts.
 */

export const EXAM_CONTENT_TTL_MS = 6 * 60 * 60_000;
export const EXAM_CONTENT_MAX_BYTES = 1_000_000;

const material = z.object({ fileId: z.string(), fileName: z.string(), extension: z.string(), sizeBytes: z.number(), description: z.string().nullable() });
const question: z.ZodType<ExamQuestion> = z.object({
  kind: z.literal("question"),
  assessmentQuestionId: z.string(),
  number: z.string(),
  type: z.enum(QuestionType),
  text: z.string(),
  marks: z.number(),
  negativeMarks: z.number(),
  options: z.array(z.object({ id: z.string(), text: z.string() })),
  response: z
    .object({ type: z.enum(ResponseType), allowedFileTypes: z.array(z.string()), maxFileSizeMb: z.number(), maxFiles: z.number(), fileRequired: z.boolean() })
    .nullable(),
  materials: z.array(material),
});
const group: z.ZodType<ExamGroup> = z.object({
  kind: z.literal("group"),
  id: z.string(),
  number: z.string(),
  groupType: z.enum(QuestionGroupType),
  text: z.string(),
  passage: z.string().nullable(),
  materials: z.array(material),
  children: z.array(question),
});
/** The cached content's shape; typed against ExamSection, so it can't drift from the real type. */
export const examSectionsSchema: z.ZodType<ExamSection[]> = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    instructions: z.string().nullable(),
    isRequired: z.boolean(),
    attemptRule: z.string(),
    attemptCount: z.number().nullable(),
    items: z.array(z.union([question, group])),
  }),
);

export function decodeExamSections(value: unknown): ExamSection[] | undefined {
  const parsed = examSectionsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export const examContentKey = (assessmentId: string, updatedAt: Date, paperUpdatedAt: Date | null) =>
  `${assessmentId}:${updatedAt.getTime()}:${paperUpdatedAt ? paperUpdatedAt.getTime() : "none"}`;

/** At most this many assessments' content in one process's memory (least recently written evicted first). */
export const MEMORY_MAX_ASSESSMENTS = 100;

const g = globalThis as typeof globalThis & {
  /** The Redis cache; null when its client couldn't be created. */
  __examContentCache?: AsyncCache<ExamSection[]> | null;
  /** The per-process memory cache (kept apart from the Redis one, so a mode change never mixes them). */
  __examContentMemoryCache?: AsyncCache<ExamSection[]>;
  /** Database loads in progress in this process, by cache key (single-flight). */
  __examContentLoads?: Map<string, Promise<ExamSection[]>>;
};

/**
 * Per-process memory store: stores its own copy of what it is given (callers can't change it), and
 * skips content larger than EXAM_CONTENT_MAX_BYTES (as Redis does), which is then loaded every time.
 */
function memoryExamContentCache(): AsyncCache<ExamSection[]> {
  if (!g.__examContentMemoryCache) {
    const store = createMemoryCache<ExamSection[]>({ maxEntries: MEMORY_MAX_ASSESSMENTS });
    g.__examContentMemoryCache = {
      get: (key) => store.get(key),
      set: async (key, value, ttlMs) => {
        if (Buffer.byteLength(JSON.stringify(value), "utf8") > EXAM_CONTENT_MAX_BYTES) return;
        await store.set(key, structuredClone(value), ttlMs);
      },
      delete: (key) => store.delete(key),
    };
  }
  return g.__examContentMemoryCache;
}

/** The cache for exam content: Redis when configured and its client could be created, otherwise memory. */
export function examContentCache(): AsyncCache<ExamSection[]> {
  if (redisEnabled()) {
    if (g.__examContentCache === undefined) {
      try {
        g.__examContentCache = createRedisCache({ redis: getRedis(), namespace: "cache:v1:exam-content", decode: decodeExamSections, maxBytes: EXAM_CONTENT_MAX_BYTES });
      } catch (err) {
        logRedisFailure("cache", "connect", err, "memory");
        g.__examContentCache = null;
      }
    }
    if (g.__examContentCache) return g.__examContentCache;
  }
  return memoryExamContentCache();
}

/** Tests: choose again on next use, with an empty memory cache and no loads in flight. */
export function resetExamContentCacheForTests() {
  delete g.__examContentCache;
  delete g.__examContentMemoryCache;
  delete g.__examContentLoads;
}

/**
 * The assessment's sections in paper order: from `cache` when allowed and present, otherwise
 * `build()` (the database). Always a private copy — the caller may reorder and tokenize it per attempt.
 *
 * Concurrent calls in this process for the same key share one cache-aside load: the first caller
 * reads the cache and, on a miss, builds and stores; the others wait for that result. If the shared
 * load fails, each waiting caller loads for itself (as every caller did before), so one failure is
 * never multiplied.
 */
export async function examSectionsFor(
  cache: AsyncCache<ExamSection[]> | null,
  assessment: { id: string; status: AssessmentStatus; updatedAt: Date; paperUpdatedAt: Date | null },
  build: () => Promise<ExamSection[]>,
): Promise<ExamSection[]> {
  if (!cache || assessment.status === AssessmentStatus.DRAFT) return build();
  const key = examContentKey(assessment.id, assessment.updatedAt, assessment.paperUpdatedAt);
  const loads = (g.__examContentLoads ??= new Map());
  const inFlight = loads.get(key);
  if (inFlight) {
    return structuredClone(await inFlight.catch(() => cached(cache, key, EXAM_CONTENT_TTL_MS, build)));
  }
  const load = cached(cache, key, EXAM_CONTENT_TTL_MS, build).finally(() => {
    if (loads.get(key) === load) loads.delete(key);
  });
  loads.set(key, load);
  return structuredClone(await load);
}
