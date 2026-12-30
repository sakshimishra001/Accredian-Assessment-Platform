/**
 * The outbox worker's polling interval, from OUTBOX_POLL_SECONDS (scripts/outbox-worker.ts).
 *
 * Unset means the default. Any value that is set must be a plain decimal number of seconds within
 * [OUTBOX_POLL_MIN_SECONDS, OUTBOX_POLL_MAX_SECONDS]; anything else is refused, never replaced by
 * the default. The bounds are what keep the worker from polling rapidly: a non-number would become
 * NaN, and Node runs a setTimeout delay that is NaN, negative or above 2^31-1 ms (~24.8 days) after
 * 1 ms, so the worker would hit the database in a tight loop.
 */
export const OUTBOX_POLL_DEFAULT_SECONDS = 30;
export const OUTBOX_POLL_MIN_SECONDS = 5;
export const OUTBOX_POLL_MAX_SECONDS = 86_400;

/** Milliseconds between outbox passes; throws (with a one-line reason) on an invalid value. */
export function outboxPollMs(raw: string | undefined): number {
  if (raw === undefined) return OUTBOX_POLL_DEFAULT_SECONDS * 1000;
  const value = raw.trim();
  // Digits with an optional fraction only: no sign, exponent, hex, "Infinity" or empty string.
  const seconds = /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds < OUTBOX_POLL_MIN_SECONDS || seconds > OUTBOX_POLL_MAX_SECONDS) {
    const shown = raw.length > 32 ? `${raw.slice(0, 32)}…` : raw;
    throw new Error(
      `OUTBOX_POLL_SECONDS must be a number of seconds from ${OUTBOX_POLL_MIN_SECONDS} to ${OUTBOX_POLL_MAX_SECONDS} (got ${JSON.stringify(shown)}); unset it to use the default of ${OUTBOX_POLL_DEFAULT_SECONDS}.`,
    );
  }
  return Math.round(seconds * 1000);
}
