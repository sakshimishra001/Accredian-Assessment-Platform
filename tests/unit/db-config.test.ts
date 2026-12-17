/**
 * Database provider selection, MySQL adapter settings, env validation, the startup session check and
 * the client factory (Task 2.7). NO DATABASE IS CONTACTED:
 * - the session check runs against a fake adapter factory (mocked);
 * - the factory tests construct real Prisma clients with real driver adapters — neither adapter
 *   connects until the first query, and none is made — so Prisma's own adapter/schema check runs for real.
 * Runs in both `test:unit` (PostgreSQL client) and `test:unit:mysql` (MySQL client).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATABASE_PROVIDERS, parseDatabaseProvider } from "@/server/db-provider";
import {
  DatabaseConfigError,
  MYSQL_POOL_DEFAULTS,
  MYSQL_SESSION_INIT_SQL,
  MYSQL_SESSION_VARIABLES,
  MYSQL_TLS_MODES,
  mysqlConnectionFromUrl,
  mysqlPoolConfig,
  mysqlTlsSetting,
  parseMysqlTlsCa,
} from "@/server/db-mysql-config";
import { EXPECTED_MYSQL_SESSION, mysqlSessionProblems, verifyDatabaseSession, verifyMysqlSession } from "@/server/db-session-check";
import { parseEnv } from "@/server/env";

const PG_URL = "postgresql://unit:pg-secret@localhost:5432/unit_test";
const MYSQL_URL = "mysql://app_user:my%40secret@db.internal:3307/assessment_test";
const SECRET = /pg-secret|my@secret|my%40secret/;

describe("DB_PROVIDER", () => {
  it("defaults to postgresql (the current database)", () => {
    expect(parseDatabaseProvider(undefined)).toBe("postgresql");
    expect(parseDatabaseProvider("")).toBe("postgresql");
    expect(parseDatabaseProvider("  ")).toBe("postgresql");
  });
  it("accepts exactly postgresql and mysql", () => {
    expect(DATABASE_PROVIDERS).toEqual(["postgresql", "mysql"]);
    expect(parseDatabaseProvider("mysql")).toBe("mysql");
    expect(parseDatabaseProvider(" postgresql ")).toBe("postgresql");
  });
  it.each(["postgres", "MySQL", "mariadb", "sqlite"])("refuses %s with a clear message", (v) => {
    expect(() => parseDatabaseProvider(v)).toThrow(/DB_PROVIDER: must be one of postgresql, mysql/);
  });
});

describe("MySQL connection settings (mysql://)", () => {
  it("reads host, port, user, password and database (percent-decoded)", () => {
    expect(mysqlConnectionFromUrl(MYSQL_URL)).toEqual({ host: "db.internal", port: 3307, user: "app_user", password: "my@secret", database: "assessment_test" });
    expect(mysqlConnectionFromUrl("mariadb://u@localhost/db").port).toBe(3306);
  });

  it.each([
    ["not a URL", "not a url", /not a valid connection string/],
    ["a PostgreSQL URL", PG_URL, /must be a mysql:\/\//],
    ["no database", "mysql://u:p@host:3306/", /exactly one database/],
    ["no user", "mysql://host:3306/db", /user name/],
    ["query parameters", "mysql://u:p@host/db?ssl=true&connectTimeout=1", /query parameters aren't supported for MySQL \(ssl, connectTimeout\)/],
  ])("refuses %s, without echoing secrets", (_label, url, message) => {
    let err: unknown;
    try {
      mysqlConnectionFromUrl(url);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DatabaseConfigError);
    expect((err as Error).message).toMatch(message);
    expect((err as Error).message).not.toMatch(SECRET);
    expect((err as Error).message).not.toContain("p@host");
  });

  it("the pool configuration: READ COMMITTED + UTC sessions, UTC dates, matched-row counts, sizing from the capacity analysis", () => {
    expect(mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL))).toEqual({
      host: "db.internal",
      port: 3307,
      user: "app_user",
      password: "my@secret",
      database: "assessment_test",
      timezone: "+00:00",
      initSql: ["SET SESSION transaction_isolation = 'READ-COMMITTED'", "SET SESSION time_zone = '+00:00'"],
      foundRows: true,
      connectionLimit: 5,
      minimumIdle: 1,
      idleTimeout: 5,
      connectTimeout: 10_000,
      acquireTimeout: 10_000,
    });
    expect(mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { poolMax: 10 }).connectionLimit).toBe(10);
    expect(MYSQL_POOL_DEFAULTS.connectTimeout).toBeGreaterThanOrEqual(10_000);
  });

  it("each pool gets its own copy of the session statements", () => {
    const a = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL));
    const b = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL));
    expect(a.initSql).toEqual(MYSQL_SESSION_INIT_SQL);
    expect(a.initSql).not.toBe(MYSQL_SESSION_INIT_SQL);
    expect(a.initSql).not.toBe(b.initSql);
  });

  // Regressions found on a real MySQL 8.4.13 server with mariadb 3.4.5 (Task 3.3F, tests/integration-mysql).
  it("sets the session through initSql, never the driver's sessionVariables option (it left sessions REPEATABLE-READ)", () => {
    const config = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { poolMax: 1 });
    expect(config).not.toHaveProperty("sessionVariables");
    expect(config).not.toHaveProperty("resetAfterUse");
  });

  it("the session statements establish exactly what the startup session check expects", () => {
    expect(MYSQL_SESSION_INIT_SQL).toEqual([
      `SET SESSION transaction_isolation = '${EXPECTED_MYSQL_SESSION.isolation}'`,
      `SET SESSION time_zone = '${EXPECTED_MYSQL_SESSION.timeZone}'`,
    ]);
    expect(EXPECTED_MYSQL_SESSION).toEqual({ isolation: MYSQL_SESSION_VARIABLES.transaction_isolation, timeZone: MYSQL_SESSION_VARIABLES.time_zone });
    for (const sql of MYSQL_SESSION_INIT_SQL) expect(sql).toMatch(/^SET SESSION [a-z_]+ = '[A-Z0-9:+-]+'$/i);
  });

  it("keeps at least one connection open (minimumIdle 0 never opens a connection), whatever the pool size", () => {
    for (const poolMax of [undefined, 1, 10]) {
      const config = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { poolMax });
      expect(config.minimumIdle).toBe(1);
      expect(config.minimumIdle!).toBeLessThanOrEqual(config.connectionLimit!);
    }
  });
});

// A syntactically valid PEM block for the format checks only (never used for a real connection).
const FAKE_CA = "-----BEGIN CERTIFICATE-----\nMIIBfakeCAforUnitTests\n-----END CERTIFICATE-----";

describe("MySQL TLS (MYSQL_TLS / MYSQL_TLS_CA)", () => {
  it("off (the default): no ssl option at all — the connection is exactly as before TLS support", () => {
    expect(mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL))).not.toHaveProperty("ssl");
    expect(mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { tls: { mode: "off" } })).not.toHaveProperty("ssl");
    expect(mysqlTlsSetting("off", FAKE_CA)).toEqual({ mode: "off" });
  });

  it("verify: TLS with the certificate checked against the system's trusted CAs", () => {
    const config = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { tls: mysqlTlsSetting("verify", undefined) });
    const { ssl, ...rest } = config;
    expect(ssl).toEqual({ rejectUnauthorized: true });
    // Everything else is unchanged by TLS.
    expect(rest).toEqual(mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL)));
  });

  it("verify with a CA: the provider's certificate is trusted, and the check is still on", () => {
    const config = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { tls: mysqlTlsSetting("verify", FAKE_CA) });
    expect(config.ssl).toEqual({ rejectUnauthorized: true, ca: `${FAKE_CA}\n` });
  });

  it("never turns the certificate check off (no 'trust any certificate' mode exists)", () => {
    for (const tls of [mysqlTlsSetting("verify", undefined), mysqlTlsSetting("verify", FAKE_CA)]) {
      const ssl = mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { tls }).ssl as { rejectUnauthorized?: boolean };
      expect(ssl.rejectUnauthorized).toBe(true);
    }
    expect(MYSQL_TLS_MODES).toEqual(["off", "verify"]);
  });

  it("a CA pasted as one line with \\n escapes becomes a proper PEM; an empty CA means the system's CAs", () => {
    expect(parseMysqlTlsCa(FAKE_CA.replace(/\n/g, "\\n"))).toBe(`${FAKE_CA}\n`);
    expect(parseMysqlTlsCa(`  ${FAKE_CA}\n\n`)).toBe(`${FAKE_CA}\n`);
    expect(mysqlTlsSetting("verify", "  ")).toEqual({ mode: "verify" });
  });

  it("refuses something that is not a PEM certificate, without echoing it", () => {
    for (const bad of ["not a certificate", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", "-----BEGIN CERTIFICATE-----"]) {
      const err = (() => {
        try {
          parseMysqlTlsCa(bad);
        } catch (e) {
          return e as Error;
        }
      })();
      expect(err).toBeInstanceOf(DatabaseConfigError);
      expect(err!.message).toMatch(/MYSQL_TLS_CA must be a PEM certificate/);
      expect(err!.message).not.toContain("abc");
      expect(err!.message).not.toContain("not a certificate");
    }
  });
});

describe("environment validation", () => {
  const valid = (extra: Record<string, string | undefined>) => parseEnv({ NODE_ENV: "test", ...extra });
  const error = (extra: Record<string, string | undefined>) => {
    try {
      valid(extra);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  it("PostgreSQL (default): unchanged — a postgresql:// URL is required", () => {
    expect(valid({ DATABASE_URL: PG_URL })).toMatchObject({ DB_PROVIDER: "postgresql", DATABASE_URL: PG_URL, DB_POOL_MAX: 5 });
    expect(error({ DATABASE_URL: MYSQL_URL })).toContain("DATABASE_URL: DATABASE_URL must be a postgresql:// connection string");
    expect(error({})).toMatch(/DATABASE_URL is required/);
  });

  it("MySQL: a mysql:// URL is required", () => {
    expect(valid({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL })).toMatchObject({ DB_PROVIDER: "mysql" });
    expect(error({ DB_PROVIDER: "mysql", DATABASE_URL: PG_URL })).toContain("must be a mysql:// connection string when DB_PROVIDER is mysql");
    expect(error({ DB_PROVIDER: "mysql", DATABASE_URL: "mysql://u:p@h/db?ssl=1" })).toContain("query parameters aren't supported");
  });

  it("refuses an unknown DB_PROVIDER", () => {
    expect(error({ DB_PROVIDER: "oracle", DATABASE_URL: PG_URL })).toMatch(/DB_PROVIDER/);
  });

  it("DB_POOL_MAX: 1–50, default 5", () => {
    expect(valid({ DATABASE_URL: PG_URL, DB_POOL_MAX: "10" }).DB_POOL_MAX).toBe(10);
    expect(error({ DATABASE_URL: PG_URL, DB_POOL_MAX: "0" })).toMatch(/DB_POOL_MAX/);
    expect(error({ DATABASE_URL: PG_URL, DB_POOL_MAX: "51" })).toMatch(/DB_POOL_MAX/);
  });

  it("the Cloud SQL connector setting is reserved: refused until it is implemented", () => {
    expect(error({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, CLOUD_SQL_INSTANCE_CONNECTION_NAME: "proj:asia-south1:db" })).toContain(
      "CLOUD_SQL_INSTANCE_CONNECTION_NAME: the Cloud SQL connector (IAM authentication) isn't implemented yet",
    );
  });

  it("MYSQL_TLS: off by default; verify accepted for MySQL, with or without a CA", () => {
    expect(valid({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL })).toMatchObject({ MYSQL_TLS: "off" });
    expect(valid({ DATABASE_URL: PG_URL })).toMatchObject({ MYSQL_TLS: "off" });
    expect(valid({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS: "verify" })).toMatchObject({ MYSQL_TLS: "verify" });
    expect(valid({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS: "verify", MYSQL_TLS_CA: FAKE_CA })).toMatchObject({ MYSQL_TLS: "verify" });
    expect(valid({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS_CA: "" })).toMatchObject({ MYSQL_TLS: "off" });
  });

  it("MYSQL_TLS: refused where it would silently do nothing, or with an unknown value", () => {
    expect(error({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS: "required" })).toContain('MYSQL_TLS must be "off" or "verify"');
    expect(error({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS: "skip-verify" })).toContain('MYSQL_TLS must be "off" or "verify"');
    expect(error({ DATABASE_URL: PG_URL, MYSQL_TLS: "verify" })).toContain("MYSQL_TLS: applies only when DB_PROVIDER is mysql");
    expect(error({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS_CA: FAKE_CA })).toContain("MYSQL_TLS_CA: is used only with MYSQL_TLS=verify");
  });

  it("MYSQL_TLS_CA: must be a PEM certificate; the value is never echoed", () => {
    const msg = error({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS: "verify", MYSQL_TLS_CA: "my@secret-not-a-cert" });
    expect(msg).toContain("MYSQL_TLS_CA must be a PEM certificate");
    expect(msg).not.toMatch(SECRET);
  });

  it("never echoes a connection string or password", () => {
    for (const msg of [error({ DATABASE_URL: MYSQL_URL }), error({ DB_PROVIDER: "mysql", DATABASE_URL: PG_URL }), error({ DB_PROVIDER: "mysql", DATABASE_URL: "mysql://u:my%40secret@h/db?x=1" })]) {
      expect(msg).not.toBe("");
      expect(msg).not.toMatch(SECRET);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Startup session check (MOCKED adapter: no database).
// ---------------------------------------------------------------------------------------------

function fakeFactory(row: unknown[] | undefined, opts: { failQuery?: boolean } = {}) {
  const calls = { connect: 0, queries: [] as string[], disposed: 0 };
  const factory = {
    provider: "mysql" as const,
    adapterName: "fake",
    connect: async () => {
      calls.connect++;
      return {
        queryRaw: async ({ sql }: { sql: string }) => {
          calls.queries.push(sql);
          if (opts.failQuery) throw new Error("connection lost");
          return { columnNames: ["isolation", "time_zone"], columnTypes: [], rows: row ? [row] : [] };
        },
        dispose: async () => void calls.disposed++,
      };
    },
  };
  return { factory: factory as unknown as Parameters<typeof verifyMysqlSession>[0], calls };
}

describe("MySQL startup session check (mocked adapter)", () => {
  it("expects READ-COMMITTED and +00:00", () => {
    expect(EXPECTED_MYSQL_SESSION).toEqual({ isolation: "READ-COMMITTED", timeZone: "+00:00" });
    expect(mysqlSessionProblems({ isolation: "READ-COMMITTED", timeZone: "+00:00" })).toEqual([]);
  });

  it("passes with the right session, reading @@session values on one connection and closing it", async () => {
    const { factory, calls } = fakeFactory(["READ-COMMITTED", "+00:00"]);
    await expect(verifyMysqlSession(factory)).resolves.toBeUndefined();
    expect(calls.queries).toEqual(["SELECT @@session.transaction_isolation AS isolation, @@session.time_zone AS time_zone"]);
    expect(calls).toMatchObject({ connect: 1, disposed: 1 });
  });

  it.each([
    ["REPEATABLE READ (MySQL's default)", ["REPEATABLE-READ", "+00:00"], /transaction isolation is "REPEATABLE-READ", expected "READ-COMMITTED"/],
    ["the server's local time zone", ["READ-COMMITTED", "SYSTEM"], /session time zone is "SYSTEM", expected "\+00:00"/],
    ["both wrong", ["SERIALIZABLE", "+05:30"], /isolation[\s\S]*time zone/],
    ["no row at all", undefined, /isolation is undefined/],
  ])("fails clearly with %s, and still closes the connection", async (_label, row, message) => {
    const { factory, calls } = fakeFactory(row as unknown[] | undefined);
    const err = await verifyMysqlSession(factory).catch((e) => e);
    expect(err).toBeInstanceOf(DatabaseConfigError);
    expect(err.message).toMatch(/^MySQL session settings are wrong:/);
    expect(err.message).toMatch(message);
    expect(calls.disposed).toBe(1);
  });

  it("a failing query is rethrown and the connection still closed", async () => {
    const { factory, calls } = fakeFactory(undefined, { failQuery: true });
    await expect(verifyMysqlSession(factory)).rejects.toThrow("connection lost");
    expect(calls.disposed).toBe(1);
  });

  it("PostgreSQL: skipped — nothing is opened, startup unchanged", async () => {
    await expect(verifyDatabaseSession({ NODE_ENV: "test", DATABASE_URL: PG_URL })).resolves.toBe("skipped");
  });
});

// ---------------------------------------------------------------------------------------------
// Client factory (db.ts): real Prisma client construction, no connection.
// ---------------------------------------------------------------------------------------------

const clientUnderTest = process.env.PRISMA_CLIENT_UNDER_TEST === "mysql" ? "mysql" : "postgresql";
const captured = vi.hoisted(() => ({ mariadbConfigs: [] as unknown[], pgConfigs: [] as unknown[], loaded: new Set<string>() }));

vi.mock("@prisma/adapter-mariadb", async (importOriginal) => {
  captured.loaded.add("@prisma/adapter-mariadb");
  const actual = await importOriginal<typeof import("@prisma/adapter-mariadb")>();
  /** The real adapter, recording the configuration it is given. */
  class RecordingPrismaMariaDb extends actual.PrismaMariaDb {
    constructor(...args: ConstructorParameters<typeof actual.PrismaMariaDb>) {
      super(...args);
      captured.mariadbConfigs.push(args[0]);
    }
  }
  return { ...actual, PrismaMariaDb: RecordingPrismaMariaDb };
});

vi.mock("@prisma/adapter-pg", async (importOriginal) => {
  captured.loaded.add("@prisma/adapter-pg");
  const actual = await importOriginal<typeof import("@prisma/adapter-pg")>();
  class RecordingPrismaPg extends actual.PrismaPg {
    constructor(...args: ConstructorParameters<typeof actual.PrismaPg>) {
      super(...args);
      captured.pgConfigs.push(args[0]);
    }
  }
  return { ...actual, PrismaPg: RecordingPrismaPg };
});

async function loadDb(env: Record<string, string | undefined>) {
  vi.resetModules();
  delete (globalThis as { prisma?: unknown }).prisma;
  vi.unstubAllEnvs();
  // The test runner's own environment must not leak in (e.g. a DATABASE_URL from .env).
  vi.stubEnv("DATABASE_URL", undefined as unknown as string);
  vi.stubEnv("DB_PROVIDER", undefined as unknown as string);
  for (const [k, v] of Object.entries(env)) if (v !== undefined) vi.stubEnv(k, v);
  return import("@/server/db");
}

describe(`client factory (built for ${clientUnderTest})`, () => {
  beforeEach(() => {
    captured.mariadbConfigs.length = 0;
    captured.pgConfigs.length = 0;
  });
  afterEach(() => {
    delete (globalThis as { prisma?: unknown }).prisma;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const matching = clientUnderTest === "mysql" ? { DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL } : { DATABASE_URL: PG_URL };
  const mismatched = clientUnderTest === "mysql" ? { DB_PROVIDER: "postgresql", DATABASE_URL: PG_URL } : { DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL };

  it("the build's driver module is the one for its client (`@/server/db-driver` → builtFor)", async () => {
    vi.resetModules();
    const driver = await import("@/server/db-driver");
    expect(driver.builtFor).toBe(clientUnderTest);
  });

  it("DB_PROVIDER matching the build: the client is created with this build's driver only", async () => {
    const mod = await loadDb(matching);
    expect(mod.databaseProvider).toBe(clientUnderTest);
    expect(typeof mod.db.$transaction).toBe("function");
    expect(clientUnderTest === "mysql" ? captured.mariadbConfigs : captured.pgConfigs).toHaveLength(1);
    expect(clientUnderTest === "mysql" ? captured.pgConfigs : captured.mariadbConfigs).toEqual([]);
  });

  // (This file imports the MariaDB adapter itself for the session-check tests, so "never loaded" is
  // only observable for pg, in the MySQL run. Bundles are checked by build:scripts and the build.)
  it.runIf(clientUnderTest === "mysql")("MySQL: nothing in the client factory loads pg or @prisma/adapter-pg", async () => {
    await loadDb(matching);
    await loadDb(mismatched).catch(() => {});
    expect(captured.loaded).not.toContain("@prisma/adapter-pg");
  });

  it("DB_PROVIDER for the other database: refused at startup with a build hint, before any driver is created", async () => {
    const err = await loadDb(mismatched).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain(`DB_PROVIDER="${mismatched.DB_PROVIDER}", but this build of the application is for ${clientUnderTest}`);
    expect(err.message).toMatch(/db:generate:mysql/);
    expect(err.message).not.toMatch(SECRET);
    expect(captured.mariadbConfigs).toEqual([]);
    expect(captured.pgConfigs).toEqual([]);
  });

  it.runIf(clientUnderTest === "mysql")("MySQL: the MariaDB adapter is given exactly the documented pool configuration (DB_POOL_MAX applied)", async () => {
    await loadDb({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, DB_POOL_MAX: "10" });
    expect(captured.mariadbConfigs).toEqual([mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { poolMax: 10 })]);
    expect(captured.mariadbConfigs[0]).not.toHaveProperty("ssl");
  });

  it.runIf(clientUnderTest === "mysql")("MySQL: MYSQL_TLS=verify (with a CA) reaches the MariaDB adapter, the certificate check on", async () => {
    await loadDb({ DB_PROVIDER: "mysql", DATABASE_URL: MYSQL_URL, MYSQL_TLS: "verify", MYSQL_TLS_CA: FAKE_CA.replace(/\n/g, "\\n") });
    expect(captured.mariadbConfigs).toEqual([mysqlPoolConfig(mysqlConnectionFromUrl(MYSQL_URL), { tls: { mode: "verify", ca: `${FAKE_CA}\n` } })]);
    expect((captured.mariadbConfigs[0] as { ssl: { rejectUnauthorized: boolean } }).ssl.rejectUnauthorized).toBe(true);
  });

  it.runIf(clientUnderTest === "postgresql")("PostgreSQL: the pg adapter gets DATABASE_URL; no MariaDB adapter is created", async () => {
    await loadDb({ DATABASE_URL: PG_URL });
    expect(captured.pgConfigs).toEqual([{ connectionString: PG_URL }]);
    expect(captured.mariadbConfigs).toEqual([]);
  });

  it("during `next build`: no database configuration needed, no client or driver created; any use fails clearly", async () => {
    const mod = await loadDb({ NEXT_PHASE: "phase-production-build", NODE_ENV: "production" });
    expect(captured.mariadbConfigs).toEqual([]);
    expect(captured.pgConfigs).toEqual([]);
    expect(() => mod.db.user).toThrow(/database is not available while `next build` runs \(accessed db\.user\)/);
    expect(() => mod.db.$transaction).toThrow(/not available while `next build`/);
    expect((globalThis as { prisma?: unknown }).prisma).toBeUndefined();
    // Awaiting it (or a module treating it as a thenable) doesn't throw.
    expect((mod.db as unknown as { then?: unknown }).then).toBeUndefined();
  });

  it("outside `next build` the database configuration is still validated when the client is created", async () => {
    const err = await loadDb(clientUnderTest === "mysql" ? { DB_PROVIDER: "mysql" } : {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/DATABASE_URL/);
  });
});
