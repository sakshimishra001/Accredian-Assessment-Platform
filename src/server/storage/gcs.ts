import "server-only";
import type { Storage, StorageOptions } from "@google-cloud/storage";
import type { GoogleAuth } from "google-auth-library";
import { GcpAuthError, gcpAuthErrorFrom } from "./gcp-auth-error";
import type { DirectUploadStorage, DirectUploadTarget, PendingObject, SignedUrlOptions } from "./index";

/*
 * Google Cloud Storage driver ("gcs"), for private buckets (files and, separately, proctoring
 * evidence). Selected only with STORAGE_DRIVER=gcs (writes) or STORAGE_READ_DRIVERS (reads).
 *
 * - Credentials come from the injected auth client (storage/gcp-auth.ts: Vercel OIDC + Workload
 *   Identity Federation + impersonation, or ADC on Cloud Run), shared by the files and evidence
 *   buckets; this module reads no key, key file or token from the environment.
 * - GCS_PROJECT_ID is always passed, so the SDK never probes the metadata server for a project.
 * - Objects are written create-only (ifGenerationMatch: 0), never with an ACL, and with
 *   "attachment" / "private, no-store" metadata; the app (or a short-lived signed URL it issues
 *   after authorizing the viewer) is the only way to read them.
 * - Errors are rebuilt from the HTTP status alone: no SDK message, URL, signed URL or token.
 *   Authentication failures arrive as GcpAuthError (stage and status only) and are passed on as such.
 * - The SDK is loaded on first use, not with every server module that imports storage.
 */

const MAX_SIGNED_SECONDS = 7 * 24 * 60 * 60;

function statusOf(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : undefined;
}

/**
 * A 404 for the bucket itself (misconfiguration), not for the object: never "not found" / "already
 * deleted". The SDK's message is only inspected here, never passed on.
 */
function isMissingBucket(err: unknown) {
  const message = (err as { message?: unknown } | null)?.message;
  return statusOf(err) === 404 && typeof message === "string" && /bucket does not exist/i.test(message);
}

/** A storage error that never carries the SDK's message (which may include URLs or response bodies). */
function storageError(op: string, err: unknown): Error {
  if (err instanceof GcpAuthError) return err;
  const status = statusOf(err);
  if (isMissingBucket(err)) return new Error(`Storage ${op} failed (bucket not found).`);
  if (status === 404) return Object.assign(new Error("Object not found."), { code: "ENOENT" });
  if (status === 412) return Object.assign(new Error("Object already exists."), { code: "EEXIST" });
  return new Error(`Storage ${op} failed${status ? ` (HTTP ${status})` : ""}.`);
}

const PENDING_PREFIX = "pending/";
/** Upload URLs: at most 1 hour (the app asks for minutes). */
const MAX_UPLOAD_URL_SECONDS = 3600;
const FINAL_METADATA = { contentDisposition: "attachment", cacheControl: "private, no-store" } as const;

export class GcsStorage implements DirectUploadStorage {
  readonly name = "gcs";
  private client: Promise<Storage> | undefined;

  constructor(
    private readonly opts: {
      bucket: string;
      projectId: string;
      /** Emulator / fake server only; never set in production. */
      apiEndpoint?: string;
      /** The shared auth client (created on first use). Without it the SDK would use its own ADC lookup. */
      auth?: () => Promise<GoogleAuth>;
      /** Tests only (e.g. a pre-authorised client); never populated from the environment. */
      storageOptions?: StorageOptions;
      assertKey: (key: string) => void;
    },
  ) {}

  private bucket() {
    this.client ??= Promise.all([import("@google-cloud/storage"), this.opts.auth?.()]).then(
      ([{ Storage }, authClient]) =>
        new Storage({
          projectId: this.opts.projectId,
          ...(this.opts.apiEndpoint ? { apiEndpoint: this.opts.apiEndpoint } : {}),
          ...(authClient ? { authClient } : {}),
          retryOptions: { maxRetries: 2 },
          ...this.opts.storageOptions,
        }),
    );
    return this.client.then((s) => s.bucket(this.opts.bucket));
  }

  async put(key: string, data: Buffer, contentType?: string) {
    this.opts.assertKey(key);
    const file = (await this.bucket()).file(key);
    try {
      await file.save(data, {
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType: contentType ?? "application/octet-stream", ...FINAL_METADATA },
      });
    } catch (err) {
      throw storageError("upload", err);
    }
  }

  async get(key: string) {
    this.opts.assertKey(key);
    const file = (await this.bucket()).file(key);
    try {
      const [data] = await file.download();
      return data;
    } catch (err) {
      throw storageError("download", err);
    }
  }

  async delete(key: string) {
    this.opts.assertKey(key);
    const file = (await this.bucket()).file(key);
    try {
      await file.delete();
    } catch (err) {
      if (statusOf(err) === 404 && !isMissingBucket(err)) return;
      throw storageError("delete", err);
    }
  }

  /**
   * A V4 signed PUT URL for a pending key (Task 3.2e). Signed headers the browser must send unchanged:
   * Content-Type (the server's choice from the extension — not proof of the content),
   * x-goog-if-generation-match: 0 (create-only: an existing object is never replaced) and
   * x-goog-content-length-range: 1,<maxBytes> (GCS refuses a body outside it). Never a credential.
   */
  async signedUploadUrl(pendingKey: string, options: { contentType: string; maxBytes: number; seconds: number }): Promise<DirectUploadTarget> {
    this.assertPending(pendingKey);
    const { contentType, maxBytes, seconds } = options;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_UPLOAD_URL_SECONDS) throw new Error("Invalid signed URL lifetime.");
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error("Invalid upload size limit.");
    if (!/^[a-z]+\/[a-z0-9.+-]+$/.test(contentType)) throw new Error("Invalid content type.");
    const file = (await this.bucket()).file(pendingKey);
    const headers = { "x-goog-if-generation-match": "0", "x-goog-content-length-range": `1,${maxBytes}` };
    const expires = Date.now() + seconds * 1000;
    try {
      const [url] = await file.getSignedUrl({ version: "v4", action: "write", expires, contentType, extensionHeaders: headers });
      return { url, method: "PUT", headers: { "content-type": contentType, ...headers }, expiresAt: new Date(expires).toISOString() };
    } catch (err) {
      const auth = gcpAuthErrorFrom(err);
      if (auth) throw auth;
      throw new Error("Storage signed URL failed.");
    }
  }

  async statPending(pendingKey: string): Promise<PendingObject | null> {
    this.assertPending(pendingKey);
    const file = (await this.bucket()).file(pendingKey);
    try {
      const [meta] = await file.getMetadata();
      const size = Number(meta.size);
      const generation = String(meta.generation ?? "");
      if (!Number.isSafeInteger(size) || size < 0 || !/^\d+$/.test(generation)) throw new Error("Storage stat failed (bad metadata).");
      return { size, generation };
    } catch (err) {
      if (statusOf(err) === 404 && !isMissingBucket(err)) return null;
      if (err instanceof Error && err.message === "Storage stat failed (bad metadata).") throw err;
      throw storageError("stat", err);
    }
  }

  async getPending(pendingKey: string, generation: string): Promise<Buffer> {
    this.assertPending(pendingKey);
    const file = (await this.bucket()).file(pendingKey, { generation: this.generationOf(generation) });
    try {
      const [data] = await file.download();
      return data;
    } catch (err) {
      throw storageError("download", err);
    }
  }

  /**
   * Copy (rewrite) exactly the checked generation of the pending object to its final key —
   * create-only (`ifGenerationMatch: 0`), so an existing final object is never replaced (EEXIST) —
   * with the server's content type and the same safe metadata as `put`. No ACL is ever sent.
   */
  async promote(pendingKey: string, generation: string, finalKey: string, contentType: string): Promise<void> {
    this.assertPending(pendingKey);
    this.opts.assertKey(finalKey);
    if (finalKey !== pendingKey.slice(PENDING_PREFIX.length)) throw new Error("Invalid storage key.");
    const source = this.generationOf(generation);
    const bucket = await this.bucket();
    try {
      await bucket.file(pendingKey, { generation: source }).copy(bucket.file(finalKey), { preconditionOpts: { ifGenerationMatch: 0 }, contentType, ...FINAL_METADATA });
    } catch (err) {
      throw storageError("promote", err);
    }
  }

  private assertPending(key: string) {
    this.opts.assertKey(key);
    if (!key.startsWith(PENDING_PREFIX)) throw new Error("Invalid storage key.");
  }

  private generationOf(generation: string) {
    if (!/^\d{1,20}$/.test(generation)) throw new Error("Invalid object generation.");
    return Number(generation);
  }

  async signedUrl(key: string, seconds: number, options: SignedUrlOptions = {}) {
    this.opts.assertKey(key);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SIGNED_SECONDS) throw new Error("Invalid signed URL lifetime.");
    const file = (await this.bucket()).file(key);
    try {
      const [url] = await file.getSignedUrl({
        version: "v4",
        action: "read",
        expires: Date.now() + seconds * 1000,
        ...(options.contentType ? { responseType: options.contentType } : {}),
        responseDisposition: options.disposition ?? "attachment",
      });
      return url;
    } catch (err) {
      // The SDK re-wraps signing errors, keeping only the message: recover the auth error from it.
      const auth = gcpAuthErrorFrom(err);
      if (auth) throw auth;
      throw new Error("Storage signed URL failed.");
    }
  }
}
