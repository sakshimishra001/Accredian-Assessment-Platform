/**
 * The shared integration-test database guard (tests/integration/test-database-guard.ts), checked
 * directly with synthetic URLs — no database, no environment loading, no migrations. The credentials
 * below are placeholders, not real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkConnectedMysqlTestDatabase,
  checkMysqlTestDatabaseUrl,
  MYSQL_TEST_DATABASE,
  TestDatabaseGuardError,
} from "../integration/test-database-guard";

// global-setup.ts runs `prisma migrate deploy` through execSync: mocked, so nothing can ever run here.
const execSync = vi.fn();
vi.mock("node:child_process", () => ({ execSync }));
// The MySQL global setup's server check and reset (they would connect): mocked, recording the order of calls.
const mysqlCalls = vi.hoisted(() => [] as string[]);
vi.mock("../integration/mysql-reset", () => ({
  verifyMysqlTestServer: vi.fn(async () => void mysqlCalls.push("verify")),
  emptyMysqlTestDatabase: vi.fn(async (_url: string, scope: string) => void mysqlCalls.push(`empty:${scope}`)),
}));


// ---------------------------------------------------------------------------------------------
// MySQL 8.4 (the integration run of vitest.config.mts): MYSQL_TEST_DATABASE_URL
// ---------------------------------------------------------------------------------------------

const MY_OK = "mysql://tester:placeholder-pw@127.0.0.1:3310/assessment_test";
const MY_DEV = "mysql://dev:placeholder-pw@127.0.0.1:3306/assessment_dev";

const mysqlRefused = (url: string | undefined, options?: Parameters<typeof checkMysqlTestDatabaseUrl>[1]) => {
  try {
    checkMysqlTestDatabaseUrl(url, options);
  } catch (err) {
    expect(err).toBeInstanceOf(TestDatabaseGuardError);
    return (err as Error).message;
  }
  throw new Error(`expected ${url} to be refused`);
};

describe("MySQL integration-test database guard: accepted", () => {
  it.each([
    ["127.0.0.1, the disposable server's port", MY_OK],
    ["localhost, any explicit port", "mysql://tester:placeholder-pw@localhost:3306/assessment_test"],
  ])("%s", (_label, url) => {
    expect(checkMysqlTestDatabaseUrl(url, { appDatabaseUrl: MY_DEV, nodeEnv: "test" })).toBe(url);
  });

  it("only assessment_test on MySQL 8.4", () => {
    expect(MYSQL_TEST_DATABASE).toMatchObject({ database: "assessment_test", serverVersionPrefix: "8.4.", protocols: ["mysql:"] });
  });
});

describe("MySQL integration-test database guard: refused", () => {
  it.each([
    ["unset", undefined, /MYSQL_TEST_DATABASE_URL is not set/],
    ["not a URL", "assessment_test", /not a valid URL/],
    ["a PostgreSQL URL", "postgresql://tester:placeholder-pw@localhost:5432/assessment_test", /must be a mysql:\/\/ URL/],
    ["the mariadb:// scheme", "mariadb://tester:placeholder-pw@localhost:3310/assessment_test", /must be a mysql:\/\/ URL/],
    ["a remote host", "mysql://tester:placeholder-pw@db.example.com:3306/assessment_test", /host must be localhost or 127.0.0.1/],
    ["a private-network host", "mysql://tester:placeholder-pw@10.0.0.5:3306/assessment_test", /host must be localhost or 127.0.0.1/],
    ["no explicit port", "mysql://tester:placeholder-pw@localhost/assessment_test", /port must be written explicitly/],
    ["the development database", MY_DEV, /database must be assessment_test/],
    ["the jobs validation database", "mysql://tester:placeholder-pw@127.0.0.1:3307/jobs_validation", /database must be assessment_test/],
    ["the outbox test database", "mysql://tester:placeholder-pw@127.0.0.1:3309/outbox_it", /database must be assessment_test/],
    ["a similar name", "mysql://tester:placeholder-pw@127.0.0.1:3310/assessment_test2", /database must be assessment_test/],
    ["no database", "mysql://tester:placeholder-pw@127.0.0.1:3310/", /database must be assessment_test/],
    ["no user", "mysql://127.0.0.1:3310/assessment_test", /must include a user name/],
    ["a query parameter", `${MY_OK}?ssl=true`, /must not carry query parameters \(got ssl\)/],
    ["a fragment", `${MY_OK}#x`, /must not contain a fragment/],
  ])("%s", (_label, url, message) => {
    expect(mysqlRefused(url)).toMatch(message);
  });

  it("refuses NODE_ENV=production, even for the correct URL", () => {
    expect(mysqlRefused(MY_OK, { nodeEnv: "production" })).toMatch(/NODE_ENV=production/);
  });

  it("refuses when the application's DATABASE_URL names the same database", () => {
    expect(mysqlRefused(MY_OK, { appDatabaseUrl: "mysql://app:placeholder-pw@127.0.0.1:3306/assessment_test" })).toMatch(/same database as DATABASE_URL/);
  });

  it("never puts the user or password in the error", () => {
    for (const url of ["mysql://secret-user:secret-pw@db.example.com:3306/assessment_test", "mysql://secret-user:secret-pw@127.0.0.1:3310/other", "mysql://secret-user:secret-pw@127.0.0.1:3310/assessment_test?ssl=secret-pw"]) {
      expect(mysqlRefused(url)).not.toMatch(/secret/);
    }
  });
});

describe("MySQL connected-server check (before migrations and before every reset)", () => {
  it("accepts assessment_test on MySQL 8.4", () => {
    expect(() => checkConnectedMysqlTestDatabase({ database: "assessment_test", version: "8.4.13" }, "test")).not.toThrow();
  });

  it.each([
    [{ database: "jobs_validation", version: "8.4.13" }, /connected to database "jobs_validation"/],
    [{ database: null, version: "8.4.13" }, /connected to database "\(none\)"/],
    [{ database: "assessment_test", version: "8.0.36" }, /MySQL 8\.0\.36, not 8\.4\.x/],
    [{ database: "assessment_test", version: "9.1.0" }, /MySQL 9\.1\.0, not 8\.4\.x/],
    [{ database: "assessment_test", version: "11.4.2-MariaDB" }, /not 8\.4\.x/],
  ])("refuses %o", (server, message) => {
    expect(() => checkConnectedMysqlTestDatabase(server, "test")).toThrow(message);
  });

  it("refuses NODE_ENV=production", () => {
    expect(() => checkConnectedMysqlTestDatabase({ database: "assessment_test", version: "8.4.13" }, "production")).toThrow(/NODE_ENV=production/);
  });
});

describe("MySQL setup paths (synthetic URLs, nothing connects or executes)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    vi.resetModules();
    execSync.mockReset();
    mysqlCalls.length = 0;
    process.env.DATABASE_URL = MY_DEV;
    // The former PostgreSQL test variable is never read.
    process.env.TEST_DATABASE_URL = "postgresql://tester:placeholder@localhost:5432/assessment_test";
    delete process.env.MYSQL_TEST_DATABASE_URL;
    delete process.env.MYSQL_TEST_DATABASE_NAME;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  const MY_BAD = [undefined, "mysql://u:p@127.0.0.1:3307/jobs_validation", "mysql://u:p@db.example.com:3306/assessment_test", "postgresql://u:p@localhost:5432/assessment_test"];

  it.each(MY_BAD)("global-setup throws before connecting or migrating: %s", async (url) => {
    if (url) process.env.MYSQL_TEST_DATABASE_URL = url;
    const { default: setup } = await import("../integration/global-setup");
    expect(() => setup()).toThrow(expect.objectContaining({ name: "TestDatabaseGuardError" }));
    expect(execSync).not.toHaveBeenCalled();
    expect(mysqlCalls).toEqual([]);
  });

  it("global-setup: server check, then the MySQL migrations on the checked URL only, then an empty database — in that order", async () => {
    process.env.MYSQL_TEST_DATABASE_URL = MY_OK;
    execSync.mockImplementation(() => void mysqlCalls.push("migrate"));
    const { default: setup } = await import("../integration/global-setup");
    await setup();
    expect(mysqlCalls).toEqual(["verify", "migrate", "empty:all"]);
    const [command, opts] = execSync.mock.calls[0] as [string, { env: Record<string, string> }];
    expect(command).toBe("npx prisma migrate deploy");
    expect(opts.env).toMatchObject({ MYSQL_DIRECT_URL: MY_OK, DATABASE_URL: MY_OK });
  });

  it("global-setup: a failed server check stops it before any migration", async () => {
    process.env.MYSQL_TEST_DATABASE_URL = MY_OK;
    const reset = await import("../integration/mysql-reset");
    vi.mocked(reset.verifyMysqlTestServer).mockRejectedValueOnce(new TestDatabaseGuardError('connected to database "other", not assessment_test.'));
    const { default: setup } = await import("../integration/global-setup");
    await expect(setup()).rejects.toThrow(/connected to database "other"/);
    expect(execSync).not.toHaveBeenCalled();
  });

  it.each(MY_BAD)("env-setup throws on import, before the app's DATABASE_URL is replaced: %s", async (url) => {
    if (url) process.env.MYSQL_TEST_DATABASE_URL = url;
    await expect(import("../integration/env-setup")).rejects.toMatchObject({ name: "TestDatabaseGuardError" });
    expect(process.env.DATABASE_URL).toBe(MY_DEV);
  });

  it("env-setup points the app at the checked MySQL test URL and names the expected database", async () => {
    process.env.MYSQL_TEST_DATABASE_URL = MY_OK;
    await import("../integration/env-setup");
    expect(process.env.DATABASE_URL).toBe(MY_OK);
    expect(process.env.MYSQL_TEST_DATABASE_NAME).toBe("assessment_test");
  });

  it("NODE_ENV=production stops both setup paths", async () => {
    process.env.MYSQL_TEST_DATABASE_URL = MY_OK;
    vi.stubEnv("NODE_ENV", "production");
    const { default: setup } = await import("../integration/global-setup");
    expect(() => setup()).toThrow(/NODE_ENV=production/);
    expect(execSync).not.toHaveBeenCalled();
    vi.resetModules();
    await expect(import("../integration/env-setup")).rejects.toThrow(/NODE_ENV=production/);
  });
});
