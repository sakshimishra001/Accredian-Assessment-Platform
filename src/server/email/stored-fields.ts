/**
 * Size limits of the email outbox columns that are fixed-length on MySQL (`CommunicationLog`).
 * PostgreSQL's `text` has no limit, but MySQL in strict mode rejects a longer value — the whole
 * email would fail to be recorded — so values are fitted before they are written, on both databases.
 *
 * Lengths count characters (Unicode code points), as MySQL's VARCHAR(n) does, not JavaScript's
 * UTF-16 units: an emoji counts once and is never cut in half.
 */

/** `CommunicationLog.subject` is VARCHAR(512). */
export const SUBJECT_MAX_CHARS = 512;
/** `CommunicationLog.providerMessageId` is VARCHAR(191). */
export const PROVIDER_MESSAGE_ID_MAX_CHARS = 191;

const ELLIPSIS = "…";

export function charCount(value: string): number {
  return Array.from(value).length;
}

/**
 * The subject as it can be stored and sent. A rendered subject over the limit (a long template
 * subject plus long variable values) keeps its first 511 characters and ends with "…", so the
 * email is still recorded and sent with a readable subject; the body is never changed.
 */
export function fitSubject(subject: string): { subject: string; truncated: boolean; originalChars: number } {
  const chars = Array.from(subject);
  if (chars.length <= SUBJECT_MAX_CHARS) return { subject, truncated: false, originalChars: chars.length };
  return { subject: chars.slice(0, SUBJECT_MAX_CHARS - 1).join("") + ELLIPSIS, truncated: true, originalChars: chars.length };
}

/**
 * The provider's message id as it can be stored, or null when it is too long to keep exactly.
 * A cut-down id would silently point at a different message, so it is never truncated.
 */
export function storableProviderMessageId(messageId: string | null | undefined): { value: string | null; dropped: boolean } {
  if (messageId === null || messageId === undefined) return { value: null, dropped: false };
  if (charCount(messageId) > PROVIDER_MESSAGE_ID_MAX_CHARS) return { value: null, dropped: true };
  return { value: messageId, dropped: false };
}
