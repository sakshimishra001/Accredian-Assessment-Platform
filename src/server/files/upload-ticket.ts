import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { decodeSecret } from "../env";

/*
 * Direct-upload tickets (Task 3.2e): a server-issued, HMAC-SHA256-signed statement of exactly one
 * permitted upload — who (user id), what for (purpose and its context ids), which object (pending
 * and final key, from a random UUID), which file (sanitised name, extension, content type), how
 * big (maximum bytes) and until when. The browser carries it from "create ticket" to "complete";
 * it holds no credential and grants nothing by itself: completion re-checks every authorization
 * rule, and the final storage key (unique in stored_files, promoted create-only) makes a ticket
 * usable for at most one stored file.
 *
 * Format: "ut1.<payload base64url>.<HMAC base64url>". The HMAC key is derived from
 * UPLOAD_TICKET_SECRET for this one use. Verification is constant-time and rejects any other
 * version, a bad signature, a malformed payload or an expired ticket — with one generic message.
 */

const VERSION = "ut1";
export const TICKET_INVALID = "This upload has expired or is not valid. Upload the file again.";

export type TicketContext =
  | { purpose: "answer"; attemptId: string; assessmentQuestionId: string; replaceAttachmentId?: string }
  | { purpose: "material"; paperQuestionId: string };

export type UploadTicket = TicketContext & {
  /** Random ticket id (also logged instead of the ticket). */
  id: string;
  userId: string;
  pendingKey: string;
  finalKey: string;
  fileName: string;
  extension: string;
  contentType: string;
  maxBytes: number;
  /** Seconds since the epoch. */
  issuedAt: number;
  expiresAt: number;
};

export class InvalidTicketError extends Error {
  readonly code = "UPLOAD_TICKET_INVALID";
  constructor() {
    super(TICKET_INVALID);
  }
}

const keyFor = (secret: string) => createHmac("sha256", decodeSecret(secret)).update("accredian/upload-ticket/v1").digest();
const mac = (secret: string, body: string) => createHmac("sha256", keyFor(secret)).update(`${VERSION}.${body}`).digest();

export const newTicketId = () => randomBytes(16).toString("base64url");

export function signTicket(ticket: UploadTicket, secret: string): string {
  const body = Buffer.from(JSON.stringify(ticket), "utf8").toString("base64url");
  return `${VERSION}.${body}.${mac(secret, body).toString("base64url")}`;
}

const isId = (v: unknown, max = 64) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) && v.length <= max;
const isStr = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;
const isInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The payload's shape, field by field (a valid signature over an unexpected shape is still refused). */
function shapeOk(t: Record<string, unknown>): boolean {
  const common =
    isId(t.id) &&
    isId(t.userId) &&
    isStr(t.pendingKey, 200) &&
    isStr(t.finalKey, 200) &&
    isStr(t.fileName, 200) &&
    typeof t.extension === "string" &&
    /^[a-z0-9]{1,8}$/.test(t.extension) &&
    isStr(t.contentType, 100) &&
    isInt(t.maxBytes) &&
    isInt(t.issuedAt) &&
    isInt(t.expiresAt);
  if (!common) return false;
  if (t.purpose === "answer") return isId(t.attemptId) && isId(t.assessmentQuestionId) && (t.replaceAttachmentId === undefined || isId(t.replaceAttachmentId));
  if (t.purpose === "material") return isId(t.paperQuestionId);
  return false;
}

/** The ticket, if the signature, version, shape and expiry are all good; otherwise InvalidTicketError. */
export function verifyTicket(token: unknown, secret: string, nowMs: number = Date.now()): UploadTicket {
  if (typeof token !== "string" || token.length > 4096) throw new InvalidTicketError();
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) throw new InvalidTicketError();
  const [, body, sig] = parts;
  const given = Buffer.from(sig, "base64url");
  const expected = mac(secret, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new InvalidTicketError();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new InvalidTicketError();
  }
  if (!payload || typeof payload !== "object" || !shapeOk(payload)) throw new InvalidTicketError();
  const ticket = payload as unknown as UploadTicket;
  if (ticket.expiresAt * 1000 <= nowMs) throw new InvalidTicketError();
  return ticket;
}
