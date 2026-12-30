import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { decodeSecret, env } from "../env";

/*
 * Opaque option tokens. Learners never see option ids: ids are created in order (a timestamp and a
 * counter), so sorting them would give away the paper's original option order even when options are
 * shuffled. Every learner-facing exam payload carries, for each option, a token
 *
 *   base64url(HMAC-SHA256(EXAM_OPTION_TOKEN_SECRET, "exam-option:v1:<attempt>:<question>:<option>"))
 *
 * cut to TOKEN_LENGTH characters (132 bits). A token is the same for the same option within an
 * attempt (refresh, another sign-in or device), different in every other attempt, bound to its
 * question, and reveals nothing about the option id or its order. The server maps it back by
 * computing the tokens of that question's options in that attempt and comparing them all — every
 * candidate, in constant time, without stopping at a match. Option ids stay as they are everywhere
 * else: stored answers, scoring, evaluation, results and staff views.
 */

export const TOKEN_LENGTH = 22;
const VERSION = "exam-option:v1";

/** The token of one option of one question in one attempt. */
export function optionToken(key: Buffer, attemptId: string, questionId: string, optionId: string): string {
  return createHmac("sha256", key).update(`${VERSION}:${attemptId}:${questionId}:${optionId}`).digest("base64url").slice(0, TOKEN_LENGTH);
}

/**
 * Map tokens to option ids for one question of one attempt: each token is compared with the token
 * of every option of the question (constant-time comparisons, no early exit). null for a token that
 * matches none — invalid, tampered, from another attempt or from another question.
 */
export function resolveOptionTokens(key: Buffer, attemptId: string, questionId: string, optionIds: readonly string[], tokens: readonly string[]): (string | null)[] {
  const candidates = optionIds.map((id) => ({ id, token: Buffer.from(optionToken(key, attemptId, questionId, id)) }));
  return tokens.map((token) => {
    // Same-length buffer either way, so a malformed token costs the same comparisons.
    const given = Buffer.alloc(TOKEN_LENGTH);
    const raw = Buffer.from(typeof token === "string" ? token : "");
    raw.copy(given, 0, 0, TOKEN_LENGTH);
    const wellFormed = raw.length === TOKEN_LENGTH;
    let match: string | null = null;
    for (const c of candidates) {
      const equal = timingSafeEqual(given, c.token);
      if (equal && wellFormed && match === null) match = c.id;
    }
    return match;
  });
}

let cachedKey: { source: string; key: Buffer } | undefined;

/** The token key from EXAM_OPTION_TOKEN_SECRET (validated by env()). Throws when it isn't set. */
export function optionTokenKey(): Buffer {
  const secret = env().EXAM_OPTION_TOKEN_SECRET;
  if (!secret) throw new Error("EXAM_OPTION_TOKEN_SECRET is not set: the exam can't deliver questions without it (see .env.example).");
  if (cachedKey?.source !== secret) cachedKey = { source: secret, key: decodeSecret(secret) };
  return cachedKey.key;
}

/** The learner-facing token of an option (uses the configured key). */
export const learnerOptionToken = (attemptId: string, questionId: string, optionId: string) => optionToken(optionTokenKey(), attemptId, questionId, optionId);
