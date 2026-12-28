import { z } from "zod";
import { DatabaseConfigError, MYSQL_TLS_MODES, mysqlConnectionFromUrl, parseMysqlTlsCa } from "./db-mysql-config";
import { REDIS_KEY_PREFIX_PATTERN } from "./redis/prefix";

/** An absolute https:// URL with a host (no credentials echoed when it isn't). */
function isHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname.length > 0;
  } catch {
    return false;
  }
}

/*
 * Server configuration. Development and tests get safe local defaults; production fails closed:
 * every setting that decides where data goes (URL, storage, email, malware scanning, proxy trust)
 * must be set explicitly, and test-only drivers are refused. Values are never echoed in errors.
 */

const minutes = (def: number, max: number) => z.coerce.number().int().min(5).max(max).default(def);
const hours = (def: number) => z.coerce.number().int().min(1).max(72).default(def);

/** Storage drivers. */
export const STORAGE_DRIVERS = ["local", "memory", "supabase", "gcs"] as const;
export type StorageDriverName = (typeof STORAGE_DRIVERS)[number];
/** Drivers that may be listed in STORAGE_READ_DRIVERS ("memory" holds nothing worth reading back). */
const READ_DRIVERS = ["local", "supabase", "gcs"] as const;
const GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** The MySQL 8.4 database: mysql://user:password@host:3306/database (checked below). */
  DATABASE_URL: z.string({ error: "DATABASE_URL is required. Copy .env.example to .env and set it." }),
  /**
   * The most connections this process opens (default 5 per web instance; the worker's
   * budget is 10). See docs/implementation/phase-3a/DATABASE_CONNECTION_CAPACITY.md.
   */
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  /**
   * Proctoring snapshots are deleted this many hours after their attempt ended (WP7; the job worker
   * checks every 15 minutes). Default 24. Violation events and proctor notes are not affected.
   */
  EVIDENCE_RETENTION_HOURS: z.coerce.number().int().min(1).max(8760).default(24),
  /**
   * How long a transaction may wait for a free pooled connection before failing (Prisma's maxWait;
   * its own default is 2 s). At an exam's start or end bell many learners queue for the few pooled
   * connections; waiting up to this long lets the queue drain instead of failing requests. At most
   * the pool's own acquire timeout (10 s, db-mysql-config.ts). Default 10000 ms.
   */
  DB_TX_MAX_WAIT_MS: z.coerce.number().int().min(1000).max(10_000).default(10_000),
  /**
   * The longest an interactive transaction may run once started, unless the call sets its own
   * (Prisma's timeout; its own default is 5 s). Default 10000 ms.
   */
  DB_TX_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(10_000),
  /**
   * Encryption of the database connection (src/server/db-mysql-config.ts). "off" (default):
   * no TLS — use only over a private network path. "verify": TLS with the server certificate and host
   * name checked (required for a database reached over the internet).
   */
  MYSQL_TLS: z.enum(MYSQL_TLS_MODES, { error: 'MYSQL_TLS must be "off" or "verify"' }).default("off"),
  /**
   * MySQL with MYSQL_TLS=verify only: the database provider's CA certificate (PEM; "\n" escapes are
   * accepted). Unset: the system's trusted CAs are used.
   */
  MYSQL_TLS_CA: z.string().optional(),
  /**
   * Reserved for the Cloud SQL Node.js connector with IAM database authentication (not implemented
   * yet): setting it is refused so nobody assumes it is in use. Until then MySQL connects with DATABASE_URL.
   */
  CLOUD_SQL_INSTANCE_CONNECTION_NAME: z.string().optional(),

  /**
   * Redis (ephemeral: presence, realtime fan-out, rate limiting, derived caches — never the system of
   * record). "memory" (default): an in-process store, no credentials. "upstash": Upstash Redis over
   * REST, which needs UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (checked below).
   * See docs/implementation/redis/REDIS_FOUNDATION.md.
   */
  REDIS_DRIVER: z.enum(["memory", "upstash"]).optional(),
  /** The database's REST URL from the Upstash console (https://…upstash.io). */
  UPSTASH_REDIS_REST_URL: z.string().optional(),
  /** The database's REST token from the Upstash console. A secret: never logged or echoed. */
  UPSTASH_REDIS_REST_TOKEN: z.string().optional(),
  /** Optional prefix for every key, e.g. "aap:staging", so environments can share one database. */
  REDIS_KEY_PREFIX: z
    .string()
    .regex(REDIS_KEY_PREFIX_PATTERN, "REDIS_KEY_PREFIX must be 1–64 letters, digits, ':', '_' or '-', starting with a letter or digit (e.g. aap:staging)")
    .refine((v) => !v.endsWith(":"), "REDIS_KEY_PREFIX must not end with ':' (the separator is added)")
    .optional(),

  /** Staff sessions end after this long without a request (default 30 minutes)… */
  STAFF_SESSION_IDLE_MINUTES: minutes(30, 8 * 60),
  /** …and at most this long after sign-in (default 12 hours). */
  STAFF_SESSION_MAX_HOURS: hours(12),
  /** Learner exam sessions: longer idle allowance (reading a long question isn't activity). */
  LEARNER_SESSION_IDLE_MINUTES: minutes(120, 12 * 60),
  LEARNER_SESSION_MAX_HOURS: hours(12),
  /** How long after results are published an exam password still signs in, to view the result. */
  RESULTS_ACCESS_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  /**
   * Where uploaded files are written: "local" (a folder on this machine), "supabase" (a private
   * Supabase Storage bucket), "gcs" (private Google Cloud Storage buckets) or "memory" (tests).
   */
  STORAGE_DRIVER: z.enum(STORAGE_DRIVERS).optional(),
  /**
   * Further drivers files may still be READ from (comma-separated: local, supabase, gcs), e.g.
   * "supabase" after switching STORAGE_DRIVER to "gcs", or "gcs" after switching back. Each file is
   * read only from the driver recorded with it; any other driver is unavailable.
   */
  STORAGE_READ_DRIVERS: z
    .string()
    .transform((v) => v.split(",").map((d) => d.trim()).filter(Boolean))
    .pipe(z.array(z.enum(READ_DRIVERS, { message: "STORAGE_READ_DRIVERS may list only local, supabase and gcs" })))
    .optional(),
  /** Folder for the local driver. Defaults to ~/.accredian-assessment/storage outside production. */
  STORAGE_LOCAL_DIR: z.string().min(1).optional(),
  /** Supabase project URL, for the "supabase" storage driver (server-side only; never NEXT_PUBLIC_). */
  SUPABASE_URL: z.url("SUPABASE_URL must be a URL such as https://your-project.supabase.co").optional(),
  /** Service-role key for the "supabase" storage driver. Server-side only: it bypasses Storage policies. */
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  /** The private bucket for the "supabase" storage driver (default "assessment-files"). */
  SUPABASE_STORAGE_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{1,62}$/, "SUPABASE_STORAGE_BUCKET must be a bucket name (lower-case letters, digits, '.', '_' or '-')")
    .optional(),
  /**
   * Optional private bucket for proctoring evidence (camera / screen snapshots) with the "supabase"
   * driver, e.g. "proctoring-evidence". When unset, evidence goes to SUPABASE_STORAGE_BUCKET.
   */
  SUPABASE_EVIDENCE_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{1,62}$/, "SUPABASE_EVIDENCE_BUCKET must be a bucket name (lower-case letters, digits, '.', '_' or '-')")
    .optional(),
  /** Private GCS bucket for files ("gcs" driver). */
  GCS_BUCKET: z.string().regex(GCS_BUCKET_RE, "GCS_BUCKET must be a bucket name (3-63 lower-case letters, digits, '.', '_' or '-')").optional(),
  /** Separate private GCS bucket for proctoring evidence ("gcs" driver). */
  GCS_EVIDENCE_BUCKET: z.string().regex(GCS_BUCKET_RE, "GCS_EVIDENCE_BUCKET must be a bucket name (3-63 lower-case letters, digits, '.', '_' or '-')").optional(),
  /** Google Cloud project of the buckets. Required with "gcs": the SDK must never probe for it. */
  GCS_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "GCS_PROJECT_ID must be a Google Cloud project id").optional(),
  /** A local GCS emulator's address (development and tests only; refused in production). */
  GCS_API_ENDPOINT: z.url("GCS_API_ENDPOINT must be a URL such as http://localhost:4443").optional(),
  /**
   * Read by the Google Cloud Storage SDK itself (not by this app): it silently redirects every
   * storage request to an emulator. Listed here only so production can refuse it.
   */
  STORAGE_EMULATOR_HOST: z.string().optional(),
  /**
   * How the "gcs" driver authenticates (required with "gcs"; never guessed):
   * "vercel-oidc" (Vercel Functions: Vercel OIDC token → Workload Identity Federation →
   * GCP_SERVICE_ACCOUNT_EMAIL) or "adc" (Cloud Run workers: the service's own service account).
   */
  GCS_AUTH_MODE: z.enum(["vercel-oidc", "adc"], { message: 'GCS_AUTH_MODE must be "vercel-oidc" or "adc"' }).optional(),
  /** The workload identity pool provider trusted for Vercel's OIDC tokens ("vercel-oidc"). */
  GCP_WORKLOAD_IDENTITY_PROVIDER: z
    .string()
    .regex(
      /^projects\/\d{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/,
      "GCP_WORKLOAD_IDENTITY_PROVIDER must look like projects/<project number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>",
    )
    .optional(),
  /** The service account the app impersonates for GCS ("vercel-oidc"). */
  GCP_SERVICE_ACCOUNT_EMAIL: z
    .string()
    .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/, "GCP_SERVICE_ACCOUNT_EMAIL must be a service account email (…@<project>.iam.gserviceaccount.com)")
    .optional(),
  /** Read by Google's libraries, not by this app: a credentials file. Listed only so production can refuse it. */
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  /** Set by Vercel on its deployments ("1"). */
  VERCEL: z.string().optional(),
  /**
   * How learner answer files and course materials are uploaded (Task 3.2e): "proxy" (default; the
   * file goes through the app, as before) or "direct" (the browser PUTs it to a short-lived signed
   * GCS URL; needs STORAGE_DRIVER "gcs" and UPLOAD_TICKET_SECRET). The proxied routes keep working
   * in both modes (the fallback).
   */
  UPLOAD_MODE: z.enum(["proxy", "direct"], { message: 'UPLOAD_MODE must be "proxy" or "direct"' }).optional(),
  /** HMAC key for direct-upload tickets: at least 32 random bytes, hex or base64. */
  UPLOAD_TICKET_SECRET: z
    .string()
    .optional()
    .refine((v) => v === undefined || decodeSecret(v).length >= 32, "UPLOAD_TICKET_SECRET must be at least 32 random bytes, hex or base64 encoded (see .env.example)"),
  /**
   * Email delivery. "outbox" records every email without sending it (no email service yet);
   * "test" also keeps them in memory for tests. A real provider can be added behind the same interface.
   */
  EMAIL_PROVIDER: z.enum(["outbox", "smtp", "test"]).optional(),
  /**
   * Which deployment this is: "production" (default when unset) or "staging". Only "staging" may run a
   * production build without real email (EMAIL_PROVIDER "outbox") or without virus scanning
   * (MALWARE_SCANNER "none"), so staging can start before the relay and clamd exist.
   */
  DEPLOYMENT_STAGE: z.enum(["staging", "production"], { error: 'DEPLOYMENT_STAGE must be "staging" or "production"' }).optional(),
  /** SMTP relay host (EMAIL_PROVIDER "smtp"), e.g. smtp-relay.gmail.com for Google Workspace. */
  SMTP_HOST: z.string().trim().min(1).optional(),
  /** SMTP port: 587 (default, STARTTLS) or 465 (implicit TLS). */
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  /**
   * Encryption: "starttls" (default; the connection must be upgraded with STARTTLS, or the send fails),
   * "implicit" (TLS from the start, port 465) or "none" (local mail catchers only; refused in production).
   */
  SMTP_TLS: z.enum(["starttls", "implicit", "none"], { error: 'SMTP_TLS must be "starttls", "implicit" or "none"' }).default("starttls"),
  /** SMTP authentication user (Workspace relay with "Require SMTP Authentication"). Set with SMTP_PASSWORD. */
  SMTP_USER: z.string().trim().min(1).optional(),
  /** SMTP authentication password (a Workspace app password). Secret: never logged or echoed. */
  SMTP_PASSWORD: z.string().min(1).optional(),
  /** The address every email is sent from, e.g. noreply@your-domain (must be allowed by the relay). */
  SMTP_FROM: z.email({ error: "SMTP_FROM must be an email address" }).optional(),
  /** Connection, greeting and inactivity limit per SMTP send. Far below the outbox lease (5 minutes). */
  SMTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(20_000),
  /** Malware scanning of uploads: "none" (files are recorded as not scanned) or "test" (tests only). */
  MALWARE_SCANNER: z.enum(["none", "clamav", "test"]).optional(),
  /** clamd's address (MALWARE_SCANNER "clamav"): a host name or IP reachable from the app over TCP. */
  CLAMD_HOST: z.string().trim().min(1).optional(),
  /** clamd's TCP port (its TCPSocket setting; ClamAV's default is 3310). */
  CLAMD_PORT: z.coerce.number().int().min(1).max(65_535).default(3310),
  /** Time to open the connection to clamd before the upload is refused as "scanner unavailable". */
  CLAMD_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(3000),
  /**
   * Time for one whole scan (send + verdict). A 50 MB file takes a few seconds on a warm clamd; keep
   * this below the upload route's own time limit. Default 60000 ms.
   */
  CLAMD_SCAN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(60_000),
  /** Public address of the app, used for links in emails and the same-origin check. */
  APP_URL: z.url().optional(),
  /**
   * "true" only behind a reverse proxy that sets X-Forwarded-For itself: the client IP (for sign-in
   * throttling and audit) is then read from it. Otherwise the header could be forged.
   */
  TRUST_PROXY: z.enum(["true", "false"]).optional(),
  /**
   * How many proxies in front of the app append to X-Forwarded-For (used only with TRUST_PROXY).
   * The client IP is the entry this many positions from the right; entries to its left are
   * client-supplied and ignored. 1 (default): one proxy, e.g. Cloud Run's front end or a local
   * Caddy. 2: a load balancer in front of that. Confirm on staging (docs/deployment/DOCKER.md).
   */
  TRUST_PROXY_HOPS: z.coerce
    .number({ error: "TRUST_PROXY_HOPS must be a whole number from 1 to 10" })
    .int({ error: "TRUST_PROXY_HOPS must be a whole number from 1 to 10" })
    .min(1, { error: "TRUST_PROXY_HOPS must be a whole number from 1 to 10" })
    .max(10, { error: "TRUST_PROXY_HOPS must be a whole number from 1 to 10" })
    .default(1),
  /**
   * Key for the opaque, per-attempt option tokens learners see instead of option ids (HMAC-SHA256).
   * At least 32 random bytes, hex or base64 encoded. Required in production; elsewhere the exam
   * refuses to deliver questions until it is set. Never sent to browsers, logged or echoed. Rotating
   * it invalidates the tokens held by open exam pages: rotate only outside exam windows.
   */
  EXAM_OPTION_TOKEN_SECRET: z
    .string()
    .optional()
    .refine((v) => v === undefined || decodeSecret(v).length >= 32, "EXAM_OPTION_TOKEN_SECRET must be at least 32 random bytes, hex or base64 encoded (see .env.example)"),
}).superRefine((v, ctx) => {
  // The URL must be a MySQL connection string (never echoed: it holds the password).
  try {
    mysqlConnectionFromUrl(v.DATABASE_URL);
  } catch (err) {
    ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: err instanceof DatabaseConfigError ? err.message : "DATABASE_URL is not a valid MySQL connection string" });
  }
  // MySQL TLS settings: refused where they would silently do nothing (never echoed: the CA is not secret,
  // but it is long and errors name settings only).
  if (v.MYSQL_TLS_CA !== undefined && v.MYSQL_TLS_CA.trim() !== "") {
    if (v.MYSQL_TLS !== "verify") {
      ctx.addIssue({ code: "custom", path: ["MYSQL_TLS_CA"], message: "is used only with MYSQL_TLS=verify; set MYSQL_TLS=verify or unset MYSQL_TLS_CA" });
    } else {
      try {
        parseMysqlTlsCa(v.MYSQL_TLS_CA);
      } catch (err) {
        ctx.addIssue({ code: "custom", path: ["MYSQL_TLS_CA"], message: err instanceof DatabaseConfigError ? err.message : "MYSQL_TLS_CA is not a valid PEM certificate" });
      }
    }
  }
  // SMTP needs a host and a sender; credentials come as a pair (never echoed: the password is secret).
  if (v.EMAIL_PROVIDER === "smtp") {
    if (!v.SMTP_HOST) ctx.addIssue({ code: "custom", path: ["SMTP_HOST"], message: 'required when EMAIL_PROVIDER is "smtp" (e.g. smtp-relay.gmail.com)' });
    if (!v.SMTP_FROM) ctx.addIssue({ code: "custom", path: ["SMTP_FROM"], message: 'required when EMAIL_PROVIDER is "smtp" (e.g. noreply@your-domain)' });
    if (!!v.SMTP_USER !== !!v.SMTP_PASSWORD) ctx.addIssue({ code: "custom", path: ["SMTP_USER"], message: "SMTP_USER and SMTP_PASSWORD must be set together" });
  }
  // ClamAV needs clamd's address.
  if (v.MALWARE_SCANNER === "clamav" && !v.CLAMD_HOST) {
    ctx.addIssue({ code: "custom", path: ["CLAMD_HOST"], message: 'required when MALWARE_SCANNER is "clamav": the host name or IP of the clamd service' });
  }
  // Upstash needs both settings; neither value is ever echoed (the token is a secret).
  if (v.REDIS_DRIVER === "upstash") {
    if (!v.UPSTASH_REDIS_REST_URL?.trim()) {
      ctx.addIssue({ code: "custom", path: ["UPSTASH_REDIS_REST_URL"], message: 'required when REDIS_DRIVER is "upstash": copy the REST URL from the Upstash console (or set REDIS_DRIVER=memory)' });
    } else if (!isHttpsUrl(v.UPSTASH_REDIS_REST_URL)) {
      ctx.addIssue({ code: "custom", path: ["UPSTASH_REDIS_REST_URL"], message: "must be the database's https:// REST URL from the Upstash console" });
    }
    if (!v.UPSTASH_REDIS_REST_TOKEN?.trim()) {
      ctx.addIssue({ code: "custom", path: ["UPSTASH_REDIS_REST_TOKEN"], message: 'required when REDIS_DRIVER is "upstash": copy the REST token from the Upstash console (or set REDIS_DRIVER=memory)' });
    }
  }
  if (v.CLOUD_SQL_INSTANCE_CONNECTION_NAME !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["CLOUD_SQL_INSTANCE_CONNECTION_NAME"],
      message: "the Cloud SQL connector (IAM authentication) isn't implemented yet; unset it and connect with DATABASE_URL",
    });
  }
});

/**
 * The bytes of a hex or base64 / base64url encoded secret (an empty buffer when it is neither).
 * Hex is tried first; base64 decoding accepts both alphabets.
 */
export function decodeSecret(value: string): Buffer {
  const v = value.trim();
  if (/^(?:[0-9a-fA-F]{2})+$/.test(v)) return Buffer.from(v, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return Buffer.from(v, "base64");
  return Buffer.alloc(0);
}

type Raw = z.infer<typeof envSchema>;

export type Env = Omit<Raw, "STORAGE_DRIVER" | "STORAGE_READ_DRIVERS" | "SUPABASE_STORAGE_BUCKET" | "EMAIL_PROVIDER" | "MALWARE_SCANNER" | "APP_URL" | "TRUST_PROXY" | "UPLOAD_MODE" | "REDIS_DRIVER"> & {
  /** "memory" when not set (development, tests, or a deliberate single instance in production). */
  REDIS_DRIVER: "memory" | "upstash";
  UPLOAD_MODE: "proxy" | "direct";
  STORAGE_DRIVER: StorageDriverName;
  /** Additional read-only drivers (never includes STORAGE_DRIVER itself). */
  STORAGE_READ_DRIVERS: Exclude<StorageDriverName, "memory">[];
  SUPABASE_STORAGE_BUCKET: string;
  EMAIL_PROVIDER: "outbox" | "smtp" | "test";
  MALWARE_SCANNER: "none" | "clamav" | "test";
  APP_URL: string;
  TRUST_PROXY: boolean;
};

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/i;

/** The private bucket used when SUPABASE_STORAGE_BUCKET isn't set. */
export const DEFAULT_SUPABASE_BUCKET = "assessment-files";

/** The database name of a mysql:// URL ("" if it can't be parsed). */
export function databaseName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

/** The settings production must set explicitly, with what is wrong about each (never its value). */
export function productionIssues(raw: Raw): string[] {
  const issues: string[] = [...uploadModeIssues(raw)];
  if (/test/i.test(databaseName(raw.DATABASE_URL))) issues.push("DATABASE_URL points at a test database; tests wipe it.");
  if (!raw.APP_URL) issues.push("APP_URL is required in production (the public https:// address of the app).");
  else {
    const url = new URL(raw.APP_URL);
    if (url.protocol !== "https:") issues.push("APP_URL must use https:// in production.");
    if (LOCAL_HOST.test(url.hostname)) issues.push("APP_URL must not point at localhost in production.");
  }
  if (!raw.STORAGE_DRIVER) issues.push("STORAGE_DRIVER is required in production.");
  else if (raw.STORAGE_DRIVER === "memory") issues.push('STORAGE_DRIVER "memory" is for tests only; files would be lost on restart.');
  // The write driver and every read driver must be fully configured.
  for (const driver of configuredDrivers(raw)) {
    if (driver === "supabase") issues.push(...supabaseStorageIssues(raw, true));
    else if (driver === "gcs") issues.push(...gcsStorageIssues(raw), ...gcsProductionIssues(raw));
    else if (driver === "local" && (!raw.STORAGE_LOCAL_DIR || !/^([a-zA-Z]:[\\/]|\/)/.test(raw.STORAGE_LOCAL_DIR))) {
      issues.push('STORAGE_LOCAL_DIR must be set to an absolute path when STORAGE_DRIVER is "local" in production.');
    }
  }
  if (raw.GCS_API_ENDPOINT) issues.push("GCS_API_ENDPOINT is for a local emulator only and is not allowed in production.");
  if (raw.STORAGE_EMULATOR_HOST) issues.push("STORAGE_EMULATOR_HOST redirects Google Cloud Storage to an emulator and is not allowed in production.");
  if (!raw.EMAIL_PROVIDER) issues.push('EMAIL_PROVIDER is required in production ("smtp"; "outbox" records emails without sending them).');
  else if (raw.EMAIL_PROVIDER === "test") issues.push('EMAIL_PROVIDER "test" is for tests only.');
  else if (raw.EMAIL_PROVIDER === "outbox" && raw.DEPLOYMENT_STAGE !== "staging") {
    issues.push('EMAIL_PROVIDER "outbox" sends no email (learners get no credentials); use "smtp" in production. Allowed only with DEPLOYMENT_STAGE=staging.');
  }
  else if (raw.EMAIL_PROVIDER === "smtp" && raw.SMTP_TLS === "none") issues.push('SMTP_TLS "none" sends email unencrypted and is for local mail catchers only; use "starttls" or "implicit" in production.');
  if (!raw.MALWARE_SCANNER) issues.push('MALWARE_SCANNER is required in production ("clamav"; "none" records uploads as not scanned).');
  else if (raw.MALWARE_SCANNER === "test") issues.push('MALWARE_SCANNER "test" is for tests only.');
  else if (raw.MALWARE_SCANNER === "none" && raw.DEPLOYMENT_STAGE !== "staging") {
    issues.push('MALWARE_SCANNER "none" leaves uploads unscanned; use "clamav" in production. Allowed only with DEPLOYMENT_STAGE=staging.');
  }
  // WP5: per-instance memory silently breaks sign-in throttling, live proctor updates and presence as
  // soon as a second instance runs, so the choice must be explicit.
  if (!raw.REDIS_DRIVER) issues.push('REDIS_DRIVER is required in production ("upstash" whenever more than one web instance can run; "memory" only for a single instance, e.g. Cloud Run max-instances=1).');
  if (!raw.TRUST_PROXY) issues.push('TRUST_PROXY is required in production ("true" only behind a proxy that sets X-Forwarded-For).');
  if (!raw.EXAM_OPTION_TOKEN_SECRET) issues.push("EXAM_OPTION_TOKEN_SECRET is required in production (at least 32 random bytes, hex or base64).");
  return issues;
}

/** What the "supabase" storage driver is missing (never a value). In production the URL must be https. */
function supabaseStorageIssues(raw: Raw, production: boolean): string[] {
  const issues: string[] = [];
  if (!raw.SUPABASE_URL) issues.push('SUPABASE_URL is required when STORAGE_DRIVER is "supabase".');
  else if (production && new URL(raw.SUPABASE_URL).protocol !== "https:") issues.push("SUPABASE_URL must use https:// in production.");
  if (!raw.SUPABASE_SERVICE_ROLE_KEY) issues.push('SUPABASE_SERVICE_ROLE_KEY is required when STORAGE_DRIVER is "supabase" (server-side only).');
  return issues;
}

/** The write driver (when set) and the read drivers, each once. */
function configuredDrivers(raw: Raw): StorageDriverName[] {
  return [...new Set([...(raw.STORAGE_DRIVER ? [raw.STORAGE_DRIVER] : []), ...(raw.STORAGE_READ_DRIVERS ?? [])])];
}

/** Direct uploads need GCS as the write driver and their own ticket key (never a value in messages). */
function uploadModeIssues(raw: Raw): string[] {
  if (raw.UPLOAD_MODE !== "direct") return [];
  const issues: string[] = [];
  if (raw.STORAGE_DRIVER !== "gcs") issues.push('UPLOAD_MODE "direct" needs STORAGE_DRIVER "gcs" (only GCS signs upload URLs); use UPLOAD_MODE "proxy" otherwise.');
  if (!raw.UPLOAD_TICKET_SECRET) issues.push('UPLOAD_TICKET_SECRET is required when UPLOAD_MODE is "direct" (at least 32 random bytes, hex or base64).');
  return issues;
}

/** What the "gcs" storage driver is missing (never a value). Credentials come from ADC, never from here. */
function gcsStorageIssues(raw: Raw): string[] {
  const issues: string[] = [];
  if (!raw.GCS_BUCKET) issues.push('GCS_BUCKET is required when the "gcs" storage driver is used.');
  if (!raw.GCS_EVIDENCE_BUCKET) issues.push('GCS_EVIDENCE_BUCKET is required when the "gcs" storage driver is used (evidence has its own bucket).');
  else if (raw.GCS_EVIDENCE_BUCKET === raw.GCS_BUCKET) issues.push("GCS_EVIDENCE_BUCKET must be a different bucket from GCS_BUCKET.");
  if (!raw.GCS_PROJECT_ID) issues.push('GCS_PROJECT_ID is required when the "gcs" storage driver is used.');
  if (!raw.GCS_AUTH_MODE) issues.push('GCS_AUTH_MODE is required when the "gcs" storage driver is used ("vercel-oidc" on Vercel, "adc" on Cloud Run).');
  else if (raw.GCS_AUTH_MODE === "vercel-oidc") {
    if (!raw.GCP_WORKLOAD_IDENTITY_PROVIDER) issues.push('GCP_WORKLOAD_IDENTITY_PROVIDER is required when GCS_AUTH_MODE is "vercel-oidc".');
    if (!raw.GCP_SERVICE_ACCOUNT_EMAIL) issues.push('GCP_SERVICE_ACCOUNT_EMAIL is required when GCS_AUTH_MODE is "vercel-oidc".');
  } else if (raw.GCP_WORKLOAD_IDENTITY_PROVIDER || raw.GCP_SERVICE_ACCOUNT_EMAIL) {
    // Two identities configured at once: refuse rather than pick one.
    issues.push('GCP_WORKLOAD_IDENTITY_PROVIDER and GCP_SERVICE_ACCOUNT_EMAIL apply only to GCS_AUTH_MODE "vercel-oidc"; remove them with "adc".');
  }
  return issues;
}

/** Production-only credential rules for the "gcs" driver: no key files, and the mode must fit the platform. */
function gcsProductionIssues(raw: Raw): string[] {
  const issues: string[] = [];
  if (raw.GOOGLE_APPLICATION_CREDENTIALS) issues.push("GOOGLE_APPLICATION_CREDENTIALS must not be set in production: GCS uses Workload Identity Federation (Vercel) or the service's own identity (Cloud Run), never a credentials file.");
  if (raw.GCS_AUTH_MODE === "adc" && raw.VERCEL) issues.push('GCS_AUTH_MODE "adc" does not work on Vercel (no metadata server); use "vercel-oidc".');
  return issues;
}

/**
 * Parse and validate a set of environment variables (exported for tests). The production rules
 * apply to a running server, not to `next build` (which also evaluates server modules): the build
 * machine needn't hold production settings, and the server checks them when it starts.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const raw = parsed.data;
  // A key that would be inlined into browser bundles must never exist.
  const exposed = Object.keys(source).filter((k) => /^NEXT_PUBLIC_.*(SUPABASE_SERVICE_ROLE|SERVICE_ROLE_KEY)/i.test(k));
  if (exposed.length) throw new Error(`Invalid environment configuration:\n  - ${exposed.join(", ")}: the service-role key must never be a NEXT_PUBLIC_ variable.`);
  if (raw.NODE_ENV !== "production") {
    const drivers = configuredDrivers(raw);
    const issues = [...(drivers.includes("supabase") ? supabaseStorageIssues(raw, false) : []), ...(drivers.includes("gcs") ? gcsStorageIssues(raw) : []), ...uploadModeIssues(raw)];
    if (issues.length) throw new Error(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
  }
  if (raw.NODE_ENV === "production" && source.NEXT_PHASE !== "phase-production-build") {
    const issues = productionIssues(raw);
    if (issues.length) throw new Error(`Invalid production configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
  }
  return {
    ...raw,
    STORAGE_DRIVER: raw.STORAGE_DRIVER ?? "local",
    STORAGE_READ_DRIVERS: [...new Set(raw.STORAGE_READ_DRIVERS ?? [])].filter((d) => d !== (raw.STORAGE_DRIVER ?? "local")),
    SUPABASE_STORAGE_BUCKET: raw.SUPABASE_STORAGE_BUCKET ?? DEFAULT_SUPABASE_BUCKET,
    EMAIL_PROVIDER: raw.EMAIL_PROVIDER ?? "outbox",
    REDIS_DRIVER: raw.REDIS_DRIVER ?? "memory",
    MALWARE_SCANNER: raw.MALWARE_SCANNER ?? "none",
    APP_URL: raw.APP_URL ?? "http://localhost:3000",
    TRUST_PROXY: raw.TRUST_PROXY === "true",
    UPLOAD_MODE: raw.UPLOAD_MODE ?? "proxy",
  };
}

let cached: Env | undefined;

/** Validated server environment. Throws a readable error on misconfiguration. */
export function env(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
