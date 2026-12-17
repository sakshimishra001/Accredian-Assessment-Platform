import type { ClaimedJob } from "./types";

/*
 * Helpers shared by the PostgreSQL and MySQL job stores: argument checks and result normalisation.
 * Pure — no database access.
 */

/** Longest duration a store accepts (lease or retry delay): 7 days. */
export const MAX_DURATION_MS = 7 * 24 * 60 * 60_000;

/** Longest lastError stored (characters). */
export const MAX_ERROR_LENGTH = 1_000;

/** A duration in whole milliseconds, 0 … MAX_DURATION_MS; anything else is a programming error. */
export function durationMs(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_DURATION_MS) throw new RangeError(`${name} must be between 0 and ${MAX_DURATION_MS} ms.`);
  return Math.round(value);
}

/** A claim limit: a whole number from 1 to 100. */
export function claimLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new RangeError("limit must be a whole number from 1 to 100.");
  return value;
}

/** Longest job type or dedupe key: the MySQL columns are VARCHAR(191); PostgreSQL TEXT gets the same limit. */
export const MAX_KEY_LENGTH = 191;

/**
 * A job type or dedupe key: 1 to MAX_KEY_LENGTH characters, used exactly as given — never trimmed
 * or case-folded, so keys differing only in case (or trailing spaces) are distinct jobs.
 */
export function jobKey(name: string, value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_LENGTH) {
    throw new RangeError(`${name} must be 1 to ${MAX_KEY_LENGTH} characters.`);
  }
  return value;
}

/** maxAttempts for a new job: a whole number from 1 to 100. */
export function maxAttemptsValue(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new RangeError("maxAttempts must be a whole number from 1 to 100.");
  return value;
}

/** lastError as stored: shortened, never empty. */
export function errorText(error: string): string {
  const text = error.trim() || "Unknown error.";
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}

/**
 * A timestamp read back from the database. Columns hold UTC; a driver may return a Date or an ISO
 * text without a zone — the latter is read as UTC. [Unverified on a real server for both drivers.]
 */
export function utcDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string") {
    const iso = value.includes("T") ? value : value.replace(" ", "T");
    const date = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`);
    if (!Number.isNaN(date.getTime())) return date;
  }
  throw new TypeError("The database returned an unreadable timestamp.");
}

/** A JSON payload read back from the database: drivers may return parsed JSON or its text. */
export function jsonPayload(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    // A JSON column always holds valid JSON, so text that doesn't parse is a JSON string value
    // the driver already decoded.
    return value;
  }
}

/** An integer column read back (drivers may return bigint for computed values). */
export function intValue(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new TypeError("The database returned a non-integer count.");
  return n;
}

/** A claimed row as both stores read it back. */
export type ClaimRow = {
  id: string;
  type: string;
  payload: unknown;
  attempts: unknown;
  maxAttempts: unknown;
  leaseOwner: string;
  startedAt: unknown;
  leaseExpiresAt: unknown;
};

/** A claimed row, normalised. */
export function claimedJob(row: ClaimRow): ClaimedJob {
  return {
    id: row.id,
    type: row.type,
    payload: jsonPayload(row.payload),
    attempts: intValue(row.attempts),
    maxAttempts: intValue(row.maxAttempts),
    leaseOwner: row.leaseOwner,
    claimedAt: utcDate(row.startedAt),
    leaseExpiresAt: utcDate(row.leaseExpiresAt),
  };
}
