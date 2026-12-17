/**
 * The shared integration-test database guard (tests/integration/test-database-guard.ts), checked
 * directly with synthetic URLs — no database, no environment loading, no migrations. The credentials
 * below are placeholders, not real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkConnectedMysqlTestDatabase,
  checkConnectedTestDatabase,
  checkMysqlTestDatabaseUrl,
  checkTestDatabaseUrl,
  MYSQL_TEST_DATABASE,
  TEST_DATABASE,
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

const OK = "postgresql://tester:placeholder@localhost:5432/assessment_test?schema=public";
const DEV = "postgresql://dev:placeholder@localhost:5432/assessment_dev?schema=public";

const refused = (url: string | undefined, options?: Parameters<typeof checkTestDatabaseUrl>[1]) => {
  try {
    checkTestDatabaseUrl(url, options);
  } catch (err) {
    expect(err).toBeInstanceOf(TestDatabaseGuardError);
    return (err as Error).message;
  }
  throw new Error(`expected ${url} to be refused`);
};

describe("integration-test database guard: accepted", () => {
  it.each([
    ["localhost with ?schema=public", OK],
    ["127.0.0.1", "postgresql://tester:placeholder@127.0.0.1:5432/assessment_test"],
    ["the postgres:// scheme", "postgres://tester:placeholder@localhost:5432/assessment_test"],
    ["no query string", "postgresql://tester@localhost:5432/assessment_test"],
  ])("%s", (_name, url) => {
    expect(checkTestDatabaseUrl(url, { appDatabaseUrl: DEV, nodeEnv: "test" })).toBe(url);
  });

  it("targets exactly the local assessment_test database on port 5432", () => {
    expect(TEST_DATABASE).toMatchObject({ hosts: ["localhost", "127.0.0.1"], port: "5432", database: "assessment_test", queryParameters: ["schema"] });
  });
});

describe("integration-test database guard: refused", () => {
  it.each([
    // Other databases, including look-alikes the old "name contains test" rule accepted.
    ["the development database", "postgresql://u:p@localhost:5432/assessment_dev"],
    ["another test-looking database", "postgresql://u:p@localhost:5432/other_test"],
    ["a prefix of the name", "postgresql://u:p@localhost:5432/assessment_test2"],
    ["different case", "postgresql://u:p@localhost:5432/Assessment_Test"],
    ["the postgres maintenance database", "postgresql://u:p@localhost:5432/postgres"],
    ["no database", "postgresql://u:p@localhost:5432/"],
    ["an encoded look-alike", "postgresql://u:p@localhost:5432/assessment%5Ftest%2Fx"],
    // Other hosts.
    ["a hosted database", "postgresql://u:p@db.example.com:5432/assessment_test"],
    ["a Supabase-style pooler", "postgresql://u:p@aws-0-ap-northeast-1.pooler.supabase.com:5432/assessment_test"],
    ["a private network address", "postgresql://u:p@10.0.0.5:5432/assessment_test"],
    ["another loopback address", "postgresql://u:p@127.0.0.2:5432/assessment_test"],
    ["IPv6 loopback", "postgresql://u:p@[::1]:5432/assessment_test"],
    ["a host that only starts with localhost", "postgresql://u:p@localhost.example.com:5432/assessment_test"],
    // Other ports.
    ["another port", "postgresql://u:p@localhost:5433/assessment_test"],
    ["the MySQL test port", "postgresql://u:p@localhost:3307/assessment_test"],
    ["an omitted port (PGPORT could choose it)", "postgresql://u:p@localhost/assessment_test"],
    // Query parameters that override the URL's host, port or database in PostgreSQL clients.
    ["?host= override", "postgresql://u:p@localhost:5432/assessment_test?host=db.example.com"],
    ["?port= override", "postgresql://u:p@localhost:5432/assessment_test?port=6543"],
    ["?db= override", "postgresql://u:p@localhost:5432/assessment_test?db=assessment_dev"],
    ["?dbname= override", "postgresql://u:p@localhost:5432/assessment_test?schema=public&dbname=assessment_dev"],
    ["?options=", "postgresql://u:p@localhost:5432/assessment_test?options=-c%20search_path%3Dx"],
    ["a fragment", "postgresql://u:p@localhost:5432/assessment_test#x"],
    // Other databases engines / not a URL.
    ["a MySQL URL", "mysql://u:p@localhost:5432/assessment_test"],
    ["not a URL", "assessment_test"],
  ])("%s", (_name, url) => {
    expect(refused(url, { appDatabaseUrl: DEV })).toMatch(/^Refusing to run integration tests: /);
  });

  it("refuses when TEST_DATABASE_URL is missing or empty", () => {
    expect(refused(undefined)).toContain("TEST_DATABASE_URL is not set");
    expect(refused("")).toContain("TEST_DATABASE_URL is not set");
  });

  it("refuses NODE_ENV=production, even for the correct URL", () => {
    expect(refused(OK, { nodeEnv: "production" })).toContain("NODE_ENV=production");
  });

  it("refuses when the application's DATABASE_URL names the same database (kept from the old guard), whatever its host", () => {
    expect(refused(OK, { appDatabaseUrl: OK })).toContain("same database as DATABASE_URL");
    expect(refused(OK, { appDatabaseUrl: "postgresql://x:y@db.example.com:6543/assessment_test" })).toContain("same database as DATABASE_URL");
    // A different application database is fine; an unparsable one is left to the app to reject.
    expect(checkTestDatabaseUrl(OK, { appDatabaseUrl: DEV })).toBe(OK);
    expect(checkTestDatabaseUrl(OK, { appDatabaseUrl: "not a url" })).toBe(OK);
  });

  it("never puts credentials or query values in the error", () => {
    const message = refused("postgresql://someone:s3cret-value@db.example.com:5432/assessment_test?schema=s3cret-schema");
    expect(message).toContain("db.example.com:5432/assessment_test");
    expect(message).not.toMatch(/someone|s3cret/);
  });
});

describe("connected-database check (before truncating)", () => {
  it("accepts only assessment_test", () => {
    expect(() => checkConnectedTestDatabase("assessment_test", "test")).not.toThrow();
    for (const name of ["assessment_dev", "other_test", "assessment_test2", "postgres", ""]) {
      expect(() => checkConnectedTestDatabase(name), name).toThrow(TestDatabaseGuardError);
    }
  });

  it("refuses NODE_ENV=production", () => {
    expect(() => checkConnectedTestDatabase("assessment_test", "production")).toThrow(/NODE_ENV=production/);
  });
});

describe("setup paths refuse a bad target before migrations or queries (synthetic URLs, nothing executed)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    vi.resetModules();
    execSync.mockReset();
    // These are the PostgreSQL setup paths: the same in the PostgreSQL and the MySQL unit runs.
    delete process.env.DB_PROVIDER;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  const BAD = [
    "postgresql://u:p@localhost:5432/other_test",
    "postgresql://u:p@db.example.com:5432/assessment_test",
    "postgresql://u:p@localhost:5433/assessment_test",
    "postgresql://u:p@localhost:5432/assessment_test?host=db.example.com",
  ];

  it.each(BAD)("global-setup throws before running prisma migrate deploy: %s", async (url) => {
    process.env.TEST_DATABASE_URL = url;
    process.env.DATABASE_URL = DEV;
    const { default: setup } = await import("../integration/global-setup");
    // resetModules loads a fresh copy of the guard module, so match the error by name and message, not class identity.
    expect(() => setup()).toThrow(expect.objectContaining({ name: "TestDatabaseGuardError", message: expect.stringMatching(/^Refusing to run integration tests: /) }));
    expect(execSync).not.toHaveBeenCalled();
  });

  it("global-setup deploys migrations to the checked URL only, with DATABASE_URL and DIRECT_URL both set to it", async () => {
    process.env.TEST_DATABASE_URL = OK;
    process.env.DATABASE_URL = DEV;
    const { default: setup } = await import("../integration/global-setup");
    setup();
    expect(execSync).toHaveBeenCalledTimes(1);
    const [command, opts] = execSync.mock.calls[0] as [string, { env: Record<string, string> }];
    expect(command).toBe("npx prisma migrate deploy");
    expect(opts.env.DATABASE_URL).toBe(OK);
    expect(opts.env.DIRECT_URL).toBe(OK);
  });

  it.each(BAD)("env-setup throws on import, before the app's DATABASE_URL is replaced: %s", async (url) => {
    process.env.TEST_DATABASE_URL = url;
    process.env.DATABASE_URL = DEV;
    await expect(import("../integration/env-setup")).rejects.toMatchObject({ name: "TestDatabaseGuardError", message: expect.stringMatching(/^Refusing to run integration tests: /) });
    expect(process.env.DATABASE_URL).toBe(DEV);
  });

  it("env-setup points the app at the checked test URL", async () => {
    process.env.TEST_DATABASE_URL = OK;
    process.env.DATABASE_URL = DEV;
    await import("../integration/env-setup");
    expect(process.env.DATABASE_URL).toBe(OK);
  });

  it("NODE_ENV=production stops both setup paths", async () => {
    process.env.TEST_DATABASE_URL = OK;
    process.env.DATABASE_URL = DEV;
    vi.stubEnv("NODE_ENV", "production");
    const { default: setup } = await import("../integration/global-setup");
    expect(() => setup()).toThrow(/NODE_ENV=production/);
    expect(execSync).not.toHaveBeenCalled();
    vi.resetModules();
    await expect(import("../integration/env-setup")).rejects.toThrow(/NODE_ENV=production/);
  });
});

// ---------------------------------------------------------------------------------------------
// MySQL 8.4 (vitest.mysql.config.mts integration run): MYSQL_TEST_DATABASE_URL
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

describe("MySQL setup paths (DB_PROVIDER=mysql; synthetic URLs, nothing connects or executes)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    vi.resetModules();
    execSync.mockReset();
    mysqlCalls.length = 0;
    process.env.DB_PROVIDER = "mysql";
    process.env.DATABASE_URL = MY_DEV;
    // A PostgreSQL test URL must never be used for the MySQL run.
    process.env.TEST_DATABASE_URL = OK;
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

  it("global-setup takes the database from the project's DB_PROVIDER, not only the process environment", async () => {
    delete process.env.DB_PROVIDER;
    process.env.MYSQL_TEST_DATABASE_URL = MY_OK;
    const { default: setup } = await import("../integration/global-setup");
    await setup({ config: { env: { DB_PROVIDER: "mysql" } } } as unknown as Parameters<typeof setup>[0]);
    expect(execSync.mock.calls[0]?.[0]).toBe("npx prisma migrate deploy --config prisma/mysql/prisma.config.ts");
  });

  it("global-setup: server check, then the MySQL migrations on the checked URL only, then an empty database — in that order", async () => {
    process.env.MYSQL_TEST_DATABASE_URL = MY_OK;
    execSync.mockImplementation(() => void mysqlCalls.push("migrate"));
    const { default: setup } = await import("../integration/global-setup");
    await setup();
    expect(mysqlCalls).toEqual(["verify", "migrate", "empty:all"]);
    const [command, opts] = execSync.mock.calls[0] as [string, { env: Record<string, string> }];
    expect(command).toBe("npx prisma migrate deploy --config prisma/mysql/prisma.config.ts");
    expect(opts.env).toMatchObject({ MYSQL_DIRECT_URL: MY_OK, DATABASE_URL: MY_OK, DIRECT_URL: MY_OK });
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
