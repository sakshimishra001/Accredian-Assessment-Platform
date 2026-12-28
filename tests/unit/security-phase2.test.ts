import { afterEach, describe, expect, it, vi } from "vitest";
import { responseConfigSchema } from "@/lib/validation/files";
import { setPasswordSchema, staffAccountSchema } from "@/lib/validation/staff";
import { parseEnv } from "@/server/env";
import { NoMalwareScanner, TestMalwareScanner } from "@/server/files/scan";
import { validateUpload } from "@/server/files/validate";
import { recentlyRecorded, resetRecentlyRecorded } from "@/server/security/recent";
import { devDatabaseProblem } from "../../scripts/db-guard";

const DB = "mysql://app:s3cr3t-value@db.internal:3306/assessment_prod";
const PROD_OK = {
  NODE_ENV: "production",
  DATABASE_URL: DB,
  APP_URL: "https://assessments.example.org",
  STORAGE_DRIVER: "local",
  STORAGE_LOCAL_DIR: "/var/lib/assessment/files",
  EMAIL_PROVIDER: "outbox",
  REDIS_DRIVER: "memory",
  MALWARE_SCANNER: "none",
  // outbox/none are only allowed on staging (see "production safety switches" below).
  DEPLOYMENT_STAGE: "staging",
  TRUST_PROXY: "true",
  EXAM_OPTION_TOKEN_SECRET: "ab".repeat(32),
};

describe("environment validation", () => {
  it("gives development safe local defaults", () => {
    const e = parseEnv({ NODE_ENV: "development", DATABASE_URL: "mysql://u:p@localhost:3306/assessment_dev" });
    expect(e).toMatchObject({ STORAGE_DRIVER: "local", EMAIL_PROVIDER: "outbox", MALWARE_SCANNER: "none", APP_URL: "http://localhost:3000", TRUST_PROXY: false });
    expect(e).toMatchObject({ STAFF_SESSION_IDLE_MINUTES: 30, STAFF_SESSION_MAX_HOURS: 12, LEARNER_SESSION_IDLE_MINUTES: 120, RESULTS_ACCESS_DAYS: 30 });
  });

  it("fails closed in production when anything is left to a default — naming each setting, never a value", () => {
    let message = "";
    try {
      parseEnv({ NODE_ENV: "production", DATABASE_URL: DB });
    } catch (err) {
      message = (err as Error).message;
    }
    for (const key of ["APP_URL", "STORAGE_DRIVER", "EMAIL_PROVIDER", "MALWARE_SCANNER", "TRUST_PROXY", "EXAM_OPTION_TOKEN_SECRET"]) expect(message).toContain(key);
    expect(message).not.toContain("s3cr3t-value");
    expect(() => parseEnv({ NODE_ENV: "production" })).toThrow(/DATABASE_URL is required/);
  });

  it("refuses development and test-only settings in production", () => {
    expect(() => parseEnv({ ...PROD_OK, APP_URL: "http://localhost:3000" })).toThrow(/https[\s\S]*localhost/);
    expect(() => parseEnv({ ...PROD_OK, STORAGE_DRIVER: "memory" })).toThrow(/tests only/);
    expect(() => parseEnv({ ...PROD_OK, STORAGE_LOCAL_DIR: undefined })).toThrow(/STORAGE_LOCAL_DIR/);
    expect(() => parseEnv({ ...PROD_OK, STORAGE_LOCAL_DIR: "relative/dir" })).toThrow(/absolute/);
    expect(() => parseEnv({ ...PROD_OK, EMAIL_PROVIDER: "test" })).toThrow(/EMAIL_PROVIDER "test"/);
    expect(() => parseEnv({ ...PROD_OK, MALWARE_SCANNER: "test" })).toThrow(/MALWARE_SCANNER "test"/);
    expect(() => parseEnv({ ...PROD_OK, DATABASE_URL: "mysql://u:p@db:3306/assessment_test" })).toThrow(/test database/);
    expect(parseEnv(PROD_OK)).toMatchObject({ APP_URL: PROD_OK.APP_URL, TRUST_PROXY: true, EMAIL_PROVIDER: "outbox" });
  });

  it("production safety switches: no email (outbox) and no virus scanning (none) only with DEPLOYMENT_STAGE=staging", () => {
    const { DEPLOYMENT_STAGE: _stage, ...prodDefault } = PROD_OK;
    void _stage;
    // Unset means production: both refused, each with its own message.
    expect(() => parseEnv(prodDefault)).toThrow(/EMAIL_PROVIDER "outbox"[\s\S]*MALWARE_SCANNER "none"/);
    expect(() => parseEnv({ ...PROD_OK, DEPLOYMENT_STAGE: "production" })).toThrow(/EMAIL_PROVIDER "outbox" sends no email/);
    expect(() => parseEnv({ ...PROD_OK, DEPLOYMENT_STAGE: "production", EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp-relay.gmail.com", SMTP_FROM: "noreply@example.org" })).toThrow(/MALWARE_SCANNER "none" leaves uploads unscanned/);
    // Real email and scanning pass in production.
    expect(parseEnv({ ...PROD_OK, DEPLOYMENT_STAGE: "production", EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp-relay.gmail.com", SMTP_FROM: "noreply@example.org", MALWARE_SCANNER: "clamav", CLAMD_HOST: "10.0.0.5" })).toMatchObject({ EMAIL_PROVIDER: "smtp", MALWARE_SCANNER: "clamav" });
    // Staging may use both.
    expect(parseEnv(PROD_OK)).toMatchObject({ EMAIL_PROVIDER: "outbox", MALWARE_SCANNER: "none", DEPLOYMENT_STAGE: "staging" });
    expect(() => parseEnv({ ...PROD_OK, DEPLOYMENT_STAGE: "prod" })).toThrow(/DEPLOYMENT_STAGE/);
  });

  it("TRUST_PROXY_HOPS: defaults to 1, accepts 1-10, refuses anything else", () => {
    expect(parseEnv(PROD_OK)).toMatchObject({ TRUST_PROXY_HOPS: 1 });
    expect(parseEnv({ ...PROD_OK, TRUST_PROXY_HOPS: "2" })).toMatchObject({ TRUST_PROXY_HOPS: 2 });
    for (const bad of ["0", "11", "1.5", "-1", "two"]) expect(() => parseEnv({ ...PROD_OK, TRUST_PROXY_HOPS: bad })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it("WP6 transaction waits: default 10 s (Prisma's own 2 s default overflowed at exam start), bounded", () => {
    expect(parseEnv(PROD_OK)).toMatchObject({ DB_TX_MAX_WAIT_MS: 10_000, DB_TX_TIMEOUT_MS: 10_000 });
    expect(parseEnv({ ...PROD_OK, DB_TX_MAX_WAIT_MS: "5000", DB_TX_TIMEOUT_MS: "30000" })).toMatchObject({ DB_TX_MAX_WAIT_MS: 5000, DB_TX_TIMEOUT_MS: 30_000 });
    for (const bad of ["999", "10001", "abc"]) expect(() => parseEnv({ ...PROD_OK, DB_TX_MAX_WAIT_MS: bad })).toThrow(/DB_TX_MAX_WAIT_MS/);
    for (const bad of ["999", "120001"]) expect(() => parseEnv({ ...PROD_OK, DB_TX_TIMEOUT_MS: bad })).toThrow(/DB_TX_TIMEOUT_MS/);
  });

  it("WP5 shared state: production must choose REDIS_DRIVER explicitly; memory elsewhere by default", () => {
    const noRedis: Record<string, string> = { ...PROD_OK };
    delete noRedis.REDIS_DRIVER;
    expect(() => parseEnv(noRedis)).toThrow(/REDIS_DRIVER is required in production/);
    expect(parseEnv(PROD_OK)).toMatchObject({ REDIS_DRIVER: "memory" });
    expect(parseEnv({ NODE_ENV: "development", DATABASE_URL: "mysql://u:p@localhost:3306/assessment_dev" })).toMatchObject({ REDIS_DRIVER: "memory" });
    expect(() => parseEnv({ ...PROD_OK, REDIS_DRIVER: "upstash" })).toThrow(/UPSTASH_REDIS_REST_URL/);
    const secret = "AXyz-secret-token";
    const e = parseEnv({ ...PROD_OK, REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: "https://eu1-example.upstash.io", UPSTASH_REDIS_REST_TOKEN: secret });
    expect(e.REDIS_DRIVER).toBe("upstash");
    try {
      parseEnv({ ...PROD_OK, REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: "http://insecure", UPSTASH_REDIS_REST_TOKEN: secret });
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it("WP7 snapshot retention: 24 hours by default, 1 hour to 1 year", () => {
    expect(parseEnv(PROD_OK)).toMatchObject({ EVIDENCE_RETENTION_HOURS: 24 });
    expect(parseEnv({ ...PROD_OK, EVIDENCE_RETENTION_HOURS: "72" })).toMatchObject({ EVIDENCE_RETENTION_HOURS: 72 });
    for (const bad of ["0", "8761", "1.5", "abc"]) expect(() => parseEnv({ ...PROD_OK, EVIDENCE_RETENTION_HOURS: bad })).toThrow(/EVIDENCE_RETENTION_HOURS/);
  });

  it("WP4 ClamAV: accepted in production; needs CLAMD_HOST; port and timeouts default and are bounded", () => {
    expect(parseEnv({ ...PROD_OK, MALWARE_SCANNER: "clamav", CLAMD_HOST: "clamd.internal" })).toMatchObject({
      MALWARE_SCANNER: "clamav",
      CLAMD_HOST: "clamd.internal",
      CLAMD_PORT: 3310,
      CLAMD_CONNECT_TIMEOUT_MS: 3000,
      CLAMD_SCAN_TIMEOUT_MS: 60_000,
    });
    expect(() => parseEnv({ ...PROD_OK, MALWARE_SCANNER: "clamav" })).toThrow(/CLAMD_HOST/);
    expect(() => parseEnv({ ...PROD_OK, MALWARE_SCANNER: "clamav", CLAMD_HOST: "clamd", CLAMD_PORT: "70000" })).toThrow(/CLAMD_PORT/);
    expect(() => parseEnv({ ...PROD_OK, MALWARE_SCANNER: "clamav", CLAMD_HOST: "clamd", CLAMD_SCAN_TIMEOUT_MS: "10" })).toThrow(/CLAMD_SCAN_TIMEOUT_MS/);
  });

  it("WP3 SMTP: accepted in production with host and sender; credentials as a pair; no unencrypted SMTP in production; never echoes the password", () => {
    const smtp = { ...PROD_OK, EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp-relay.gmail.com", SMTP_FROM: "noreply@example.org" };
    expect(parseEnv(smtp)).toMatchObject({ EMAIL_PROVIDER: "smtp", SMTP_PORT: 587, SMTP_TLS: "starttls", SMTP_TIMEOUT_MS: 20_000 });
    expect(parseEnv({ ...smtp, SMTP_USER: "relay@example.org", SMTP_PASSWORD: "app-pass" })).toMatchObject({ SMTP_USER: "relay@example.org" });
    expect(() => parseEnv({ ...smtp, SMTP_HOST: undefined })).toThrow(/SMTP_HOST/);
    expect(() => parseEnv({ ...smtp, SMTP_FROM: undefined })).toThrow(/SMTP_FROM/);
    expect(() => parseEnv({ ...smtp, SMTP_FROM: "not-an-address" })).toThrow(/SMTP_FROM/);
    expect(() => parseEnv({ ...smtp, SMTP_TLS: "none" })).toThrow(/SMTP_TLS "none"/);
    expect(() => parseEnv({ ...smtp, SMTP_TIMEOUT_MS: "600000" })).toThrow(/SMTP_TIMEOUT_MS/);
    let message = "";
    try {
      parseEnv({ ...smtp, SMTP_PASSWORD: "only-the-password-s3cret" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/SMTP_USER and SMTP_PASSWORD/);
    expect(message).not.toContain("only-the-password-s3cret");
  });

  it("the option-token key: required in production, at least 32 bytes (hex or base64) wherever it is set, never echoed", () => {
    const weak = "short-but-not-32-bytes";
    let message = "";
    try {
      parseEnv({ ...PROD_OK, EXAM_OPTION_TOKEN_SECRET: weak });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/EXAM_OPTION_TOKEN_SECRET must be at least 32 random bytes/);
    expect(message).not.toContain(weak);
    expect(() => parseEnv({ ...PROD_OK, EXAM_OPTION_TOKEN_SECRET: undefined })).toThrow(/EXAM_OPTION_TOKEN_SECRET is required in production/);
    expect(() => parseEnv({ ...PROD_OK, EXAM_OPTION_TOKEN_SECRET: "ab".repeat(31) })).toThrow(/at least 32/); // 31 bytes of hex
    expect(() => parseEnv({ ...PROD_OK, EXAM_OPTION_TOKEN_SECRET: Buffer.alloc(32, 7).toString("base64url") })).not.toThrow();
    expect(() => parseEnv({ ...PROD_OK, EXAM_OPTION_TOKEN_SECRET: "CHANGE_ME_GENERATE_32_RANDOM_BYTES" })).toThrow(/at least 32/); // the .env.example placeholder
    // Outside production it may be unset (the exam then refuses to deliver questions), but never weak.
    expect(() => parseEnv({ NODE_ENV: "development", DATABASE_URL: "mysql://u:p@localhost:3306/assessment_dev" })).not.toThrow();
    expect(() => parseEnv({ NODE_ENV: "development", DATABASE_URL: "mysql://u:p@localhost:3306/assessment_dev", EXAM_OPTION_TOKEN_SECRET: weak })).toThrow(/at least 32/);
  });

  it("`next build` isn't a server start: production rules are checked when the server starts instead", () => {
    expect(() => parseEnv({ NODE_ENV: "production", DATABASE_URL: DB, NEXT_PHASE: "phase-production-build" })).not.toThrow();
    expect(() => parseEnv({ NODE_ENV: "production", DATABASE_URL: DB, NEXT_PHASE: "phase-production-server" })).toThrow(/Invalid production configuration/);
  });
});

describe("development-only database commands", () => {
  it("refuse production, non-development databases and a missing URL", () => {
    expect(devDatabaseProblem("reset", { NODE_ENV: "production", DATABASE_URL: "mysql://u:p@h/assessment_dev" })).toMatch(/production/);
    expect(devDatabaseProblem("reset", { DATABASE_URL: DB })).toMatch(/doesn't look like a development database/);
    expect(devDatabaseProblem("reset", { DATABASE_URL: DB })).not.toContain("s3cr3t-value");
    expect(devDatabaseProblem("reset", {})).toMatch(/not set/);
    expect(devDatabaseProblem("reset", { DATABASE_URL: "mysql://u:p@localhost:3306/assessment_dev" })).toBeNull();
    expect(devDatabaseProblem("reset", { DATABASE_URL: "mysql://u:p@localhost:3306/assessment_test" })).toBeNull();
    expect(devDatabaseProblem("reset", { DATABASE_URL: "mysql://u:p@localhost:3306/scratch", ALLOW_DEV_DB_COMMAND: "scratch" })).toBeNull();
  });
});

describe("file security", () => {
  const rules = (allowed: string[]) => ({ allowed, maxBytes: 1024 * 1024 });
  const OLE = Buffer.from("d0cf11e0a1b11ae1000000", "hex");
  const docx = (extra = "") => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`[Content_Types].xml word/document.xml ${extra}`)]);

  it("no longer accepts SVG or legacy binary Office files, even where an old setting allows them", () => {
    for (const ext of ["doc", "xls", "ppt"]) expect(() => validateUpload({ name: `old.${ext}`, data: OLE }, rules([ext]))).toThrow(/no longer accepted/);
    expect(() => validateUpload({ name: "logo.svg", data: Buffer.from("<svg></svg>") }, rules(["svg"]))).toThrow(/no longer accepted/);
  });

  it("refuses Office files carrying macros or ActiveX controls", () => {
    expect(validateUpload({ name: "ok.docx", data: docx() }, rules(["docx"])).extension).toBe("docx");
    expect(() => validateUpload({ name: "m.docx", data: docx("word/vbaProject.bin") }, rules(["docx"]))).toThrow(/macros/);
    expect(() => validateUpload({ name: "a.docx", data: docx("word/activeX/activeX1.xml") }, rules(["docx"]))).toThrow(/macros or ActiveX/);
  });

  it("drops retired types from older response settings instead of failing the save", () => {
    expect(responseConfigSchema.parse({ type: "FILE", allowedFileTypes: ["doc", "docx", "SVG", "pdf"] }).allowedFileTypes).toEqual(["docx", "pdf"]);
    expect(responseConfigSchema.safeParse({ type: "FILE", allowedFileTypes: ["doc"] }).success).toBe(false);
  });

  it("scanner: 'none' never reports a file as clean; the test scanner flags the EICAR test file", async () => {
    expect(await new NoMalwareScanner().scan()).toEqual({ status: "NOT_SCANNED" });
    const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
    expect(await new TestMalwareScanner().scan(eicar)).toMatchObject({ status: "INFECTED", signature: "EICAR-Test-File" });
    expect(await new TestMalwareScanner().scan(Buffer.from("a,b\n1,2\n"))).toEqual({ status: "CLEAN", scanner: "test" });
  });
});

describe("staff accounts", () => {
  it("only staff roles can be created", () => {
    expect(staffAccountSchema.safeParse({ name: "Asha", email: "A@X.org", role: "ADMIN" }).data).toEqual({ name: "Asha", email: "a@x.org", role: "ADMIN" });
    expect(staffAccountSchema.safeParse({ name: "Asha", email: "a@x.org", role: "LEARNER" }).success).toBe(false);
  });

  it("password rules: long enough, within bcrypt's 72 bytes, confirmed", () => {
    const ok = { token: "t".repeat(43), password: "correct horse battery", confirm: "correct horse battery" };
    expect(setPasswordSchema.safeParse(ok).success).toBe(true);
    expect(setPasswordSchema.safeParse({ ...ok, password: "short", confirm: "short" }).success).toBe(false);
    const long = "é".repeat(40); // 80 bytes
    expect(setPasswordSchema.safeParse({ ...ok, password: long, confirm: long }).success).toBe(false);
    expect(setPasswordSchema.safeParse({ ...ok, confirm: "something else" }).error?.issues[0].path).toEqual(["confirm"]);
  });
});

describe("audit de-duplication", () => {
  it("records a key once per window", () => {
    resetRecentlyRecorded();
    expect(recentlyRecorded("k", 1000, 0)).toBe(false);
    expect(recentlyRecorded("k", 1000, 999)).toBe(true);
    expect(recentlyRecorded("k", 1000, 1000)).toBe(false);
  });
});

describe("session cookie", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses the __Host- prefix in production only", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    expect((await import("@/lib/auth/constants")).SESSION_COOKIE_NAME).toBe("__Host-aap_session");
    vi.stubEnv("NODE_ENV", "development");
    vi.resetModules();
    expect((await import("@/lib/auth/constants")).SESSION_COOKIE_NAME).toBe("aap_session");
  });
});
