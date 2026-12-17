/*
 * LOADTEST markers and guards, shared by the seed, verify and cleanup scripts.
 *
 * Every record the load test creates carries the LOADTEST marker, and cleanup deletes only records
 * that carry it:
 *  - users:       email ends with "@loadtest.invalid" (a reserved TLD — never a real mailbox) AND
 *                 name starts with "LOADTEST "
 *  - course:      code "LOADTEST" (name "LOADTEST Course")
 *  - batches:     name starts with "LOADTEST " in the LOADTEST course
 *  - paper:       name starts with "LOADTEST " in the LOADTEST course
 *  - questions:   text starts with "[LOADTEST] " and created by the LOADTEST admin
 *  - assessments: name starts with "LOADTEST ", in the LOADTEST course, created by the LOADTEST admin
 * Attempts, answers, proctoring events, notifications, evidence and extensions are found only
 * through LOADTEST assessments.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LT_DOMAIN = "loadtest.invalid";
export const LT_NAME_PREFIX = "LOADTEST ";
export const LT_COURSE_CODE = "LOADTEST";
export const LT_COURSE_NAME = "LOADTEST Course";
export const LT_BATCH_NAME = "LOADTEST Batch";
export const LT_PROBE_BATCH_NAME = "LOADTEST Probe Batch";
export const LT_PAPER_NAME = "LOADTEST Paper";
export const LT_QUESTION_PREFIX = "[LOADTEST] ";
export const LT_ASSESSMENT_PREFIX = "LOADTEST Assessment ";
export const LT_PROBE_ASSESSMENT_NAME = "LOADTEST Probe Assessment";

export const LEARNER_COUNT = 100;
export const PROCTOR_COUNT = 5;

const pad = (n: number, w = 3) => String(n).padStart(w, "0");
export const learnerEmail = (i: number) => `lt-learner-${pad(i)}@${LT_DOMAIN}`;
export const learnerName = (i: number) => `${LT_NAME_PREFIX}Learner ${pad(i)}`;
export const proctorEmail = (i: number) => `lt-proctor-${i}@${LT_DOMAIN}`;
export const proctorName = (i: number) => `${LT_NAME_PREFIX}Proctor ${i}`;
export const UNASSIGNED_PROCTOR = { email: `lt-proctor-unassigned@${LT_DOMAIN}`, name: `${LT_NAME_PREFIX}Unassigned Proctor` };
export const ADMIN = { email: `lt-admin@${LT_DOMAIN}`, name: `${LT_NAME_PREFIX}Admin` };
export const PROBE_LEARNER = { email: `lt-probe-learner@${LT_DOMAIN}`, name: `${LT_NAME_PREFIX}Probe Learner` };

/** The marker test for a user — both conditions, so a real account can never match by accident. */
export function isLoadtestUser(u: { email: string; name: string }) {
  return u.email.toLowerCase().endsWith(`@${LT_DOMAIN}`) && u.name.startsWith(LT_NAME_PREFIX);
}

/** Prisma where-clause for LOADTEST users (the same two conditions). */
export const loadtestUserWhere = { email: { endsWith: `@${LT_DOMAIN}` }, name: { startsWith: LT_NAME_PREFIX } } as const;

/** The shared password of every LOADTEST account (never stored in the repository). */
export function loadtestPassword(): string {
  const p = process.env.LOADTEST_PASSWORD ?? "";
  if (p.length < 12) throw new Error("Set LOADTEST_PASSWORD (at least 12 characters) — the password of every LOADTEST account.");
  return p;
}

export const ROOT = path.resolve(import.meta.dirname, "../..");
export const GENERATED = path.join(ROOT, "loadtest", ".generated");
export const RUN_FILE = path.join(GENERATED, "run.json");

export interface RunQuestion {
  /** 0-based index within its kind (MCQ 0–19, short answer 0–1). */
  index: number;
  kind: "MCQ" | "SA";
  assessmentQuestionId: string;
  /** MCQ only: option ids in display order (A, B, C, D). */
  optionIds: string[];
  /** MCQ only: option texts in display order (for the browser tests). */
  optionTexts: string[];
}

export interface RunFile {
  runId: string;
  createdAt: string;
  baseUrl: string | null;
  assessmentId: string;
  assessmentName: string;
  startAt: string;
  endAt: string;
  durationMinutes: number;
  questions: RunQuestion[];
  learners: { index: number; email: string }[];
  proctors: { index: number; email: string }[];
  unassignedProctor: { email: string };
  admin: { email: string };
  probe: { assessmentId: string; learnerEmail: string };
}

export function writeRunFile(run: RunFile) {
  mkdirSync(GENERATED, { recursive: true });
  writeFileSync(RUN_FILE, JSON.stringify(run, null, 2));
}

export function readRunFile(): RunFile {
  return JSON.parse(readFileSync(RUN_FILE, "utf8")) as RunFile;
}

/** The database host (never the credentials), for "you are about to touch X" messages. */
export function databaseHost(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? "").host || "(unset)";
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

export function requireFlag(flag: string, what: string) {
  if (!process.argv.includes(flag)) {
    console.error(`Refusing to ${what} without ${flag}. Database: ${databaseHost()}`);
    process.exit(2);
  }
}

export const argValue = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
