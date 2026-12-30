import "server-only";
import { z } from "zod";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { FILE_TYPES, MATERIAL_EXTENSIONS } from "@/lib/files/types";
import { ownAttemptWhere } from "@/lib/learner/ownership";
import type { SessionUser } from "../auth/session";
import { assertAdmin } from "../authz";
import { db } from "../db";
import { env } from "../env";
import { InvalidTicketError, newTicketId, signTicket, TICKET_INVALID, verifyTicket, type TicketContext, type UploadTicket } from "../files/upload-ticket";
import { precheckUpload, validateUpload } from "../files/validate";
import { directUploadStorage, finalKeyFor, newDirectUploadKeys, type DirectUploadStorage, type DirectUploadTarget } from "../storage";
import { withOpenAttempt } from "./attempts";
import {
  answerFileRules,
  assertCanUpload,
  deleteUnreferencedFiles,
  loadDraftPaperItem,
  MATERIAL_MAX_BYTES,
  parseMaterialDescription,
  recordAnswerFile,
  recordMaterial,
  scanFile,
  type StoredMeta,
} from "./files";

/*
 * Direct browser-to-GCS uploads of answer files and course materials (Task 3.2e).
 *
 *   1. createUploadTicket — the server checks everything it can before any bytes exist (role,
 *      ownership, open attempt and deadline, question file rules and count, draft paper, type and
 *      declared size) and returns a signed ticket plus a short-lived signed PUT URL for a *pending*
 *      key. No credential leaves the server.
 *   2. The browser PUTs the file to GCS (create-only, content type and size range signed).
 *   3. completeDirectUpload — the ticket is verified (signature, expiry, user, purpose, context);
 *      the pending object's real size is checked; its bytes are read (that exact generation),
 *      validated with the same rules as proxied uploads (content, not the browser's type) and
 *      malware-scanned; it is promoted create-only to the final key; only then is the StoredFile
 *      recorded, with the open-attempt / draft-paper rules re-checked in that transaction.
 *
 * At most one StoredFile per ticket: its final key is unique in stored_files and promotion never
 * overwrites, so a replay or a duplicate completion returns the first result, and a concurrent one
 * is refused while the first is in flight. Pending objects are deleted after use or on refusal; any
 * left behind (abandoned uploads, failed deletes) are removed by the bucket's lifecycle rule on the
 * "pending/" prefix (DevOps). A final object whose record failed is deleted at once, or logged.
 */

const MB = 1024 * 1024;
/** How long the browser has to start the PUT. */
export const UPLOAD_URL_SECONDS = 15 * 60;
/** How long the ticket can be completed: the URL's lifetime plus time for a slow upload to finish. */
export const TICKET_SECONDS = 30 * 60;

/** Direct uploads are not enabled (UPLOAD_MODE "proxy") or the write driver can't sign uploads: use the proxied route. */
export class DirectUploadsOffError extends Error {
  readonly code = "DIRECT_UPLOADS_OFF";
  constructor() {
    super("Direct uploads are not enabled.");
  }
}

function directSetup(): { provider: DirectUploadStorage; secret: string } {
  const e = env();
  const provider = e.UPLOAD_MODE === "direct" ? directUploadStorage() : null;
  if (!provider || !e.UPLOAD_TICKET_SECRET) throw new DirectUploadsOffError();
  return { provider, secret: e.UPLOAD_TICKET_SECRET };
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const fileFields = { fileName: z.string().min(1).max(1000), size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) };
const ticketRequest = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("answer"), attemptId: id, assessmentQuestionId: id, replaceAttachmentId: id.optional(), ...fileFields }),
  z.object({ purpose: z.literal("material"), paperQuestionId: id, ...fileFields }),
]);
export type TicketRequest = z.input<typeof ticketRequest>;

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new ValidationError("The upload request is not valid.");
  return r.data;
}

/** The type rules and size limit that apply to this context (the question's, or the materials'). */
async function rulesFor(actor: SessionUser, ctx: TicketContext): Promise<{ allowed: readonly string[]; maxBytes: number; assessmentId?: string }> {
  if (ctx.purpose === "material") return { allowed: MATERIAL_EXTENSIONS, maxBytes: MATERIAL_MAX_BYTES };
  const attempt = await db.assessmentAttempt.findFirst({ where: ownAttemptWhere(actor.id, ctx.attemptId), select: { assessmentId: true } });
  if (!attempt) throw new NotFoundError("Attempt not found.");
  const rules = await answerFileRules(db, attempt.assessmentId, ctx.assessmentQuestionId);
  return { allowed: rules.allowedFileTypes, maxBytes: rules.maxFileSizeMb * MB, assessmentId: attempt.assessmentId };
}

export interface TicketResponse {
  ticket: string;
  upload: DirectUploadTarget;
  maxBytes: number;
}

/** Step 1: authorize the upload and hand out a ticket and a signed PUT URL. */
export async function createUploadTicket(actor: SessionUser, input: unknown, now: Date = new Date()): Promise<TicketResponse> {
  const { provider, secret } = directSetup();
  const req = parse(ticketRequest, input);
  assertCanUpload(actor, req.purpose);
  const ctx: TicketContext =
    req.purpose === "answer"
      ? { purpose: "answer", attemptId: req.attemptId, assessmentQuestionId: req.assessmentQuestionId, ...(req.replaceAttachmentId ? { replaceAttachmentId: req.replaceAttachmentId } : {}) }
      : { purpose: "material", paperQuestionId: req.paperQuestionId };

  if (ctx.purpose === "material") {
    assertAdmin(actor);
    await loadDraftPaperItem(db, ctx.paperQuestionId);
  }
  const rules = await rulesFor(actor, ctx);
  const { fileName, extension } = precheckUpload(req.fileName, req.size, rules);
  if (ctx.purpose === "answer") {
    // The same open-attempt rules as an upload (lock, deadline, pause, section limits), and the count.
    await withOpenAttempt(actor, ctx.attemptId, now, async (tx, attempt) => {
      const r = await answerFileRules(tx, attempt.assessmentId, ctx.assessmentQuestionId);
      const attachments = await tx.answerAttachment.findMany({ where: { response: { attemptId: ctx.attemptId, assessmentQuestionId: ctx.assessmentQuestionId } }, select: { id: true } });
      if (ctx.replaceAttachmentId) {
        if (!attachments.some((a) => a.id === ctx.replaceAttachmentId)) throw new NotFoundError("File to replace not found.");
      } else if (attachments.length >= r.maxFiles) {
        throw new ValidationError(r.maxFiles === 1 ? "This question takes one file. Replace or remove the current file first." : `This question takes at most ${r.maxFiles} files.`, {
          file: ["Too many files"],
        });
      }
    });
  }

  const { pendingKey, finalKey } = newDirectUploadKeys(ctx.purpose, extension, now);
  const issuedAt = Math.floor(now.getTime() / 1000);
  const ticket: UploadTicket = {
    ...ctx,
    id: newTicketId(),
    userId: actor.id,
    pendingKey,
    finalKey,
    fileName,
    extension,
    contentType: FILE_TYPES[extension].mime,
    maxBytes: rules.maxBytes,
    issuedAt,
    expiresAt: issuedAt + TICKET_SECONDS,
  };
  const upload = await provider.signedUploadUrl(pendingKey, { contentType: ticket.contentType, maxBytes: ticket.maxBytes, seconds: UPLOAD_URL_SECONDS });
  return { ticket: signTicket(ticket, secret), upload, maxBytes: ticket.maxBytes };
}

const completeRequest = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("answer"), attemptId: id, ticket: z.string().max(4096) }),
  z.object({ purpose: z.literal("material"), ticket: z.string().max(4096), description: z.unknown().optional() }),
]);
export type CompleteRequest = z.input<typeof completeRequest>;

/** One structured line, no ticket, URL, credential or content: enough to find and remove an object later. */
function logObject(evt: string, ticket: UploadTicket, key: string, reason: string) {
  console.error(JSON.stringify({ evt, ticketId: ticket.id, purpose: ticket.purpose, storageKey: key, reason }));
}

async function discardPending(provider: DirectUploadStorage, ticket: UploadTicket) {
  try {
    await provider.delete(ticket.pendingKey);
  } catch {
    logObject("storage.pending_not_deleted", ticket, ticket.pendingKey, "delete-failed");
  }
}

/** The result of an earlier, successful completion of this ticket (replay / duplicate), if any. */
async function earlierResult(actor: SessionUser, ticket: UploadTicket) {
  const file = await db.storedFile.findUnique({ where: { storageKey: ticket.finalKey }, select: { id: true, uploadedById: true } });
  if (!file) return null;
  if (file.uploadedById !== actor.id) throw new ValidationError(TICKET_INVALID);
  if (ticket.purpose === "answer") {
    const a = await db.answerAttachment.findFirst({
      where: { fileId: file.id, response: { attemptId: ticket.attemptId } },
      select: { id: true, file: { select: { id: true, fileName: true, extension: true, sizeBytes: true } } },
    });
    if (!a) throw new ConflictError("This upload was already completed.");
    return { attachmentId: a.id, file: a.file };
  }
  const m = await db.paperQuestionMaterial.findFirst({
    where: { fileId: file.id, paperQuestionId: ticket.paperQuestionId },
    select: { id: true, description: true, file: { select: { id: true, fileName: true, extension: true, sizeBytes: true, mimeType: true } } },
  });
  if (!m) throw new ConflictError("This upload was already completed.");
  return m;
}

/** Step 3: check the uploaded object and record it. Safe to repeat: a completed ticket returns its result. */
export async function completeDirectUpload(actor: SessionUser, input: unknown, now: Date = new Date()) {
  const { provider, secret } = directSetup();
  const req = parse(completeRequest, input);
  let ticket: UploadTicket;
  try {
    ticket = verifyTicket(req.ticket, secret, now.getTime());
  } catch (err) {
    if (err instanceof InvalidTicketError) throw new ValidationError(TICKET_INVALID);
    throw err;
  }
  // Bound to this user, purpose and context; the keys must be the pair this server generates.
  const contextOk = req.purpose === ticket.purpose && (req.purpose !== "answer" || (ticket.purpose === "answer" && req.attemptId === ticket.attemptId));
  if (ticket.userId !== actor.id || !contextOk || finalKeyFor(ticket.pendingKey) !== ticket.finalKey) throw new ValidationError(TICKET_INVALID);
  assertCanUpload(actor, ticket.purpose);
  const description = ticket.purpose === "material" ? parseMaterialDescription(req.purpose === "material" ? req.description : undefined) : null;

  const earlier = await earlierResult(actor, ticket);
  if (earlier) return earlier;

  const pending = await provider.statPending(ticket.pendingKey);
  if (!pending) {
    // A concurrent completion may have just finished (and removed the pending object).
    const done = await earlierResult(actor, ticket);
    if (done) return done;
    throw new NotFoundError("The uploaded file wasn’t found. Upload it again.");
  }

  // Everything below reads and checks exactly this generation of the pending object.
  let scanMeta: Pick<StoredMeta, "scanStatus" | "scannedBy">;
  let checked: ReturnType<typeof validateUpload>;
  try {
    if (pending.size > ticket.maxBytes) precheckUpload(ticket.fileName, pending.size, { allowed: [ticket.extension], maxBytes: ticket.maxBytes });
    const rules = await rulesFor(actor, ticket);
    const data = await provider.getPending(ticket.pendingKey, pending.generation);
    if (data.length !== pending.size) throw new ConflictError("The upload changed while it was being checked. Upload it again.");
    checked = validateUpload({ name: ticket.fileName, data }, { allowed: rules.allowed, maxBytes: Math.min(rules.maxBytes, ticket.maxBytes) });
    if (checked.extension !== ticket.extension) throw new ValidationError(TICKET_INVALID);
    scanMeta = await scanFile(actor, ticket.purpose, checked);
  } catch (err) {
    // Refused (invalid, too large, infected, no longer allowed): the pending object goes.
    if (err instanceof ValidationError || err instanceof ConflictError || err instanceof NotFoundError) await discardPending(provider, ticket);
    throw err;
  }

  try {
    await provider.promote(ticket.pendingKey, pending.generation, ticket.finalKey, checked.mimeType);
  } catch (err) {
    if ((err as { code?: unknown }).code === "EEXIST") {
      // Another completion of this ticket promoted it first: its result, or "in progress".
      const done = await earlierResult(actor, ticket);
      if (done) return done;
      throw new ConflictError("This upload is already being completed. Try again in a moment.");
    }
    throw err;
  }

  const meta: StoredMeta = { storageKey: ticket.finalKey, storageDriver: provider.name, ...scanMeta };
  const v = checked;
  let result: unknown;
  let replacedFileId: string | null = null;
  try {
    if (ticket.purpose === "answer") {
      const r = await recordAnswerFile(actor, ticket.attemptId, ticket.assessmentQuestionId, v, meta, { replaceAttachmentId: ticket.replaceAttachmentId }, now);
      result = r.result;
      replacedFileId = r.replacedFileId;
    } else {
      result = await recordMaterial(actor, ticket.paperQuestionId, v, meta, description);
    }
  } catch (err) {
    // No record: the final object must not stay behind (it would be unreachable). Delete it, or log it.
    try {
      await provider.delete(ticket.finalKey);
    } catch {
      logObject("storage.object_not_deleted", ticket, ticket.finalKey, "record-failed");
    }
    await discardPending(provider, ticket);
    throw err;
  }
  await discardPending(provider, ticket);
  if (replacedFileId) await deleteUnreferencedFiles([replacedFileId], actor.id);
  return result;
}
