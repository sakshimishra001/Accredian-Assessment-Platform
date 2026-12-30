import "server-only";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { StorageClient } from "@supabase/storage-js";
import { env, STORAGE_DRIVERS, type Env, type StorageDriverName } from "../env";
import type { GoogleAuth } from "google-auth-library";
import { GcsStorage } from "./gcs";

/*
 * Storage abstraction. The application stores and reads file bytes only through this interface,
 * using opaque keys it generated itself; the database keeps the metadata (see StoredFile). Drivers:
 * a local folder (development), memory (tests), a private Supabase Storage bucket and private Google
 * Cloud Storage buckets (storage/gcs.ts). New files go to STORAGE_DRIVER; files written earlier are
 * read from the driver recorded with them, which must be STORAGE_DRIVER or in STORAGE_READ_DRIVERS.
 * Every read goes through the application's own authorization (services/files.ts). No public URLs
 * ever; the one exception to "served by the app" is proctoring evidence with a driver that signs URLs: a
 * short-lived signed URL, created only after the viewer is authorized (services/proctoring-evidence.ts).
 */

export interface SignedUrlOptions {
  contentType?: string;
  disposition?: "inline" | "attachment";
}

export interface StorageProvider {
  /** Driver name stored with each file, so a file is always read back from where it was written. */
  readonly name: string;
  /** `contentType` is what the stored object is served as, when a driver serves it itself (signed URLs). */
  put(key: string, data: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Idempotent: deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
  /**
   * A URL for the object valid for `seconds` (drivers that can; the caller authorizes first).
   * `options` sets the type and disposition the URL serves the object with, where the driver can.
   */
  signedUrl?(key: string, seconds: number, options?: SignedUrlOptions): Promise<string>;
}

/**
 * Direct browser uploads (Task 3.2e; GCS only). The browser PUTs the bytes to a short-lived signed
 * URL for a *pending* key; the server then checks the object and promotes it, create-only, to the
 * final key it records. Pending keys never appear in a StoredFile row, so no app route serves them.
 */
export interface DirectUploadTarget {
  url: string;
  method: "PUT";
  /** Headers the browser must send exactly (they are part of the signature). */
  headers: Record<string, string>;
  expiresAt: string;
}
export interface PendingObject {
  size: number;
  generation: string;
}
export interface DirectUploadStorage extends StorageProvider {
  /** A signed, create-only PUT URL for a pending key, bound to the content type and size range. */
  signedUploadUrl(pendingKey: string, options: { contentType: string; maxBytes: number; seconds: number }): Promise<DirectUploadTarget>;
  /** The pending object's size and generation, or null if there is none. */
  statPending(pendingKey: string): Promise<PendingObject | null>;
  /** That exact generation of the pending object's bytes. */
  getPending(pendingKey: string, generation: string): Promise<Buffer>;
  /** Copy that exact generation to the final key, create-only (EEXIST if the final key exists), with safe metadata. */
  promote(pendingKey: string, generation: string, finalKey: string, contentType: string): Promise<void>;
}
export const supportsDirectUpload = (p: StorageProvider): p is DirectUploadStorage => "signedUploadUrl" in p && "promote" in p;

/**
 * Keys look like "answer/2026/10/<uuid>.pdf", or for proctoring evidence
 * "proctoring/assessment/<id>/attempt/<id>/camera/<uuid>.jpg" — generated here, never taken from a client.
 */
const KEY_RE =
  /^((pending\/)?(material|answer)\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.[a-z0-9]{1,8}|proctoring\/assessment\/[A-Za-z0-9_-]{1,64}\/attempt\/[A-Za-z0-9_-]{1,64}\/(camera|screen)\/[0-9a-f-]{36}\.jpg)$/;

/** Where an evidence snapshot is stored: under its assessment and attempt (ids from the database). */
export function newEvidenceKey(assessmentId: string, attemptId: string, kind: "camera" | "screen"): string {
  const key = `proctoring/assessment/${assessmentId}/attempt/${attemptId}/${kind}/${randomUUID()}.jpg`;
  assertKey(key);
  return key;
}

export function newStorageKey(purpose: "material" | "answer", extension: string, now = new Date()): string {
  const key = `${purpose}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.${extension}`;
  assertKey(key);
  return key;
}

export function assertKey(key: string) {
  if (!KEY_RE.test(key)) throw new Error("Invalid storage key.");
}

const PENDING = "pending/";
export const isPendingKey = (key: string) => key.startsWith(PENDING);
/** The pending key a direct upload is PUT to, and the final key it is promoted to (same random id). */
export function newDirectUploadKeys(purpose: "material" | "answer", extension: string, now = new Date()) {
  const finalKey = newStorageKey(purpose, extension, now);
  const pendingKey = PENDING + finalKey;
  assertKey(pendingKey);
  return { pendingKey, finalKey };
}
/** The final key for a pending key, after checking both. */
export function finalKeyFor(pendingKey: string) {
  assertKey(pendingKey);
  if (!isPendingKey(pendingKey)) throw new Error("Invalid storage key.");
  return pendingKey.slice(PENDING.length);
}

/** Files on a local disk folder. Keys are validated and resolved strictly inside the root. */
export class LocalDiskStorage implements StorageProvider {
  readonly name = "local";
  constructor(private readonly root: string) {}

  private pathOf(key: string) {
    assertKey(key);
    const root = path.resolve(this.root);
    const full = path.resolve(root, ...key.split("/"));
    if (!full.startsWith(root + path.sep)) throw new Error("Invalid storage key.");
    return full;
  }

  async put(key: string, data: Buffer) {
    // (The content type isn't needed: local files are always served by the app.)
    const full = this.pathOf(key);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, data, { flag: "wx" });
  }

  async get(key: string) {
    return readFile(this.pathOf(key));
  }

  async delete(key: string) {
    await rm(this.pathOf(key), { force: true });
  }
}

/** In-memory storage for tests: nothing touches the disk. */
export class MemoryStorage implements StorageProvider {
  readonly name = "memory";
  private readonly objects = new Map<string, Buffer>();

  async put(key: string, data: Buffer) {
    assertKey(key);
    if (this.objects.has(key)) throw new Error("Object already exists.");
    this.objects.set(key, Buffer.from(data));
  }

  async get(key: string) {
    assertKey(key);
    const data = this.objects.get(key);
    if (!data) throw Object.assign(new Error("Object not found."), { code: "ENOENT" });
    return Buffer.from(data);
  }

  async delete(key: string) {
    this.objects.delete(key);
  }

  /** Test helper: keys currently stored. */
  keys() {
    return [...this.objects.keys()];
  }
}

/**
 * A private Supabase Storage bucket, reached from the server only with the service-role key (which
 * bypasses Storage policies — so it must never reach a browser; this module is server-only and the
 * key is read from a non-public environment variable). Objects are written under the same opaque,
 * server-generated keys as the other drivers, never overwritten, and always served through the
 * application (no public or signed URLs).
 */
export class SupabaseStorage implements StorageProvider {
  readonly name = "supabase";
  private readonly files: ReturnType<StorageClient["from"]>;

  constructor(opts: { url: string; serviceRoleKey: string; bucket: string; fetch?: typeof fetch }) {
    const endpoint = `${opts.url.replace(/\/+$/, "")}/storage/v1`;
    const client = new StorageClient(endpoint, { apikey: opts.serviceRoleKey, Authorization: `Bearer ${opts.serviceRoleKey}` }, opts.fetch);
    this.files = client.from(opts.bucket);
  }

  async put(key: string, data: Buffer, contentType?: string) {
    assertKey(key);
    // Files are served by the app with their own headers (the object is opaque); evidence images
    // are served from a signed URL, so they keep their image type.
    const { error } = await this.files.upload(key, data, { upsert: false, contentType: contentType ?? "application/octet-stream" });
    if (error) throw new Error(`Storage upload failed: ${error.message}`);
  }

  async get(key: string) {
    assertKey(key);
    const { data, error } = await this.files.download(key);
    if (error || !data) {
      const status = error && "status" in error ? Number((error as { status?: unknown }).status) : undefined;
      if (status === 404 || /not.?found/i.test(error?.message ?? "")) throw Object.assign(new Error("Object not found."), { code: "ENOENT" });
      throw new Error(`Storage download failed: ${error?.message ?? "no data"}`);
    }
    return Buffer.from(await data.arrayBuffer());
  }

  async delete(key: string) {
    assertKey(key);
    // Removing a missing object succeeds (an empty result), so this is idempotent.
    const { error } = await this.files.remove([key]);
    if (error) throw new Error(`Storage delete failed: ${error.message}`);
  }

  async signedUrl(key: string, seconds: number) {
    assertKey(key);
    const { data, error } = await this.files.createSignedUrl(key, seconds);
    if (error || !data?.signedUrl) throw new Error(`Storage signed URL failed: ${error?.message ?? "no URL"}`);
    return data.signedUrl;
  }
}

// ---------------------------------------------------------------------------
// Provider registries (files and proctoring evidence)
// ---------------------------------------------------------------------------

/**
 * A file or evidence row names a driver that isn't configured here (not STORAGE_DRIVER nor in
 * STORAGE_READ_DRIVERS), or an unknown one. Reads fail with this — never by trying another driver.
 */
export class StorageUnavailableError extends Error {
  readonly code = "STORAGE_UNAVAILABLE";
  /** The recorded driver, if it is a known driver name (anything else is reported as "unknown"). */
  readonly driver: string;
  constructor(driver: string) {
    const known = (STORAGE_DRIVERS as readonly string[]).includes(driver) ? driver : "unknown";
    super(`Storage driver "${known}" is not configured.`);
    this.driver = known;
  }
}

type Kind = "files" | "evidence";
const registries: Record<Kind, Map<StorageDriverName, StorageProvider>> = { files: new Map(), evidence: new Map() };

/**
 * One Google auth client per process, shared by the files and evidence GCS providers (one service
 * account for both buckets), so tokens are exchanged once. Loaded on first GCS use.
 */
let gcpAuth: Promise<GoogleAuth> | undefined;
function sharedGcpAuth(e: Env): Promise<GoogleAuth> {
  gcpAuth ??= import("./gcp-auth").then(({ createGcpAuth, gcpAuthSettings }) => createGcpAuth(gcpAuthSettings(e)));
  return gcpAuth;
}

/** Test helper: forget every created provider and the auth client (after changing the environment). */
export function resetStorageProvidersForTests() {
  registries.files.clear();
  registries.evidence.clear();
  gcpAuth = undefined;
}

function gcsProvider(e: Env, bucket: string | undefined): StorageProvider {
  if (!bucket || !e.GCS_PROJECT_ID) throw new Error('The "gcs" storage driver needs GCS_BUCKET, GCS_EVIDENCE_BUCKET and GCS_PROJECT_ID.');
  return new GcsStorage({ bucket, projectId: e.GCS_PROJECT_ID, apiEndpoint: e.GCS_API_ENDPOINT, auth: () => sharedGcpAuth(e), assertKey });
}

function supabaseProvider(e: Env, bucket: string): StorageProvider {
  if (!e.SUPABASE_URL || !e.SUPABASE_SERVICE_ROLE_KEY) throw new Error('STORAGE_DRIVER "supabase" needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  return new SupabaseStorage({ url: e.SUPABASE_URL, serviceRoleKey: e.SUPABASE_SERVICE_ROLE_KEY, bucket });
}

function createFileProvider(driver: StorageDriverName, e: Env): StorageProvider {
  switch (driver) {
    case "memory":
      return new MemoryStorage();
    case "supabase":
      return supabaseProvider(e, e.SUPABASE_STORAGE_BUCKET);
    case "gcs":
      return gcsProvider(e, e.GCS_BUCKET);
    case "local":
      return new LocalDiskStorage(e.STORAGE_LOCAL_DIR ?? path.join(homedir(), ".accredian-assessment", "storage"));
  }
}

/**
 * Evidence: GCS always uses its own bucket (GCS_EVIDENCE_BUCKET); Supabase its own bucket when
 * SUPABASE_EVIDENCE_BUCKET is set (else the files bucket); local and memory share the files provider.
 */
function createEvidenceProvider(driver: StorageDriverName, e: Env): StorageProvider {
  if (driver === "gcs") return gcsProvider(e, e.GCS_EVIDENCE_BUCKET);
  if (driver === "supabase" && e.SUPABASE_EVIDENCE_BUCKET && e.SUPABASE_EVIDENCE_BUCKET !== e.SUPABASE_STORAGE_BUCKET) {
    return supabaseProvider(e, e.SUPABASE_EVIDENCE_BUCKET);
  }
  return providerOf("files", driver);
}

function providerOf(kind: Kind, driver: StorageDriverName): StorageProvider {
  const registry = registries[kind];
  let p = registry.get(driver);
  if (!p) {
    const e = env();
    p = kind === "files" ? createFileProvider(driver, e) : createEvidenceProvider(driver, e);
    registry.set(driver, p);
  }
  return p;
}

/** The provider for a recorded driver, if it is the write driver or a configured read driver. */
function recordedProvider(kind: Kind, driver: string): StorageProvider {
  const e = env();
  const configured: string[] = [e.STORAGE_DRIVER, ...e.STORAGE_READ_DRIVERS];
  if (!configured.includes(driver)) throw new StorageUnavailableError(driver);
  return providerOf(kind, driver as StorageDriverName);
}

/** The provider new files are written to (STORAGE_DRIVER), created once per process. */
export function storage(): StorageProvider {
  return providerOf("files", env().STORAGE_DRIVER);
}

/** The files provider for direct uploads (the write driver), if it signs upload URLs (GCS). */
export function directUploadStorage(): DirectUploadStorage | null {
  const p = storage();
  return supportsDirectUpload(p) ? p : null;
}

/** The provider new proctoring evidence is written to (see createEvidenceProvider). */
export function evidenceStorage(): StorageProvider {
  return providerOf("evidence", env().STORAGE_DRIVER);
}

/**
 * The provider a stored file was written with: the write driver or one of STORAGE_READ_DRIVERS.
 * Anything else throws StorageUnavailableError — there is no fallback to another provider.
 */
export function storageFor(driver: string): StorageProvider {
  return recordedProvider("files", driver);
}

/** The evidence provider an evidence snapshot was written with (same rules as storageFor). */
export function evidenceStorageFor(driver: string): StorageProvider {
  return recordedProvider("evidence", driver);
}
