import type { PoolConfig } from "mariadb";

/*
 * MySQL 8.4 connection settings for @prisma/adapter-mariadb (7.10.0, driver mariadb 3.4.5). Option
 * names and units are the driver's own (node_modules/mariadb/types/share.d.ts). Pure: no I/O, no
 * secrets in errors. Used by the client factory (db.ts) and the startup session check, so both open
 * connections with exactly the same settings.
 */

/** The MySQL configuration failed a check. Messages name settings, never their values or credentials. */
export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

/**
 * Session settings every connection must have: READ COMMITTED — the exam code's lock-then-read pattern
 * needs per-statement snapshots, as on PostgreSQL (docs/implementation/mysql/TRANSACTIONS_AND_ISOLATION.md)
 * — and UTC for database-side time (CURRENT_TIMESTAMP(3) defaults, NOW()). The startup session check
 * (db-session-check.ts) expects exactly these values.
 */
export const MYSQL_SESSION_VARIABLES = { transaction_isolation: "READ-COMMITTED", time_zone: "+00:00" } as const;

/**
 * The statements that establish MYSQL_SESSION_VARIABLES, run by the driver (`initSql`) on every new
 * connection and again after a connection reset. Not the driver's `sessionVariables` option: with
 * mariadb 3.4.5 on MySQL 8.4.13 it left sessions at the server default (REPEATABLE-READ) — verified on
 * a real server (Task 3.3F; tests/integration-mysql). Values are fixed constants, never input.
 */
export const MYSQL_SESSION_INIT_SQL: readonly string[] = [
  `SET SESSION transaction_isolation = '${MYSQL_SESSION_VARIABLES.transaction_isolation}'`,
  `SET SESSION time_zone = '${MYSQL_SESSION_VARIABLES.time_zone}'`,
];

/**
 * Pool sizing from docs/implementation/phase-3a/DATABASE_CONNECTION_CAPACITY.md: at most 5
 * connections per web instance (the worker budget is 10 — set DB_POOL_MAX=10 there), idle connections
 * above the minimum closed after 5 s.
 *
 * minimumIdle is 1, not 0: mariadb 3.4.5 only opens connections while the idle count is below
 * minimumIdle, so with 0 the pool never opens one and every query fails with a pool timeout (verified
 * on MySQL 8.4.13, Task 3.3F). 1 keeps one connection per process; not the driver's default (= the
 * limit), which would keep every connection open and ignore the idle timeout.
 */
export const MYSQL_POOL_DEFAULTS = {
  connectionLimit: 5,
  minimumIdle: 1,
  /** Seconds (driver unit). */
  idleTimeout: 5,
  /** Milliseconds: opening a new connection (driver default 1 s — too short for a cloud database). */
  connectTimeout: 10_000,
  /** Milliseconds: waiting for a free pooled connection. */
  acquireTimeout: 10_000,
} as const;

export interface MysqlConnection {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

/**
 * Host, port, user, password and database from a mysql:// (or mariadb://) URL. Query parameters are
 * refused rather than silently ignored: every driver setting is fixed here, in code.
 */
export function mysqlConnectionFromUrl(url: string): MysqlConnection {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DatabaseConfigError("DATABASE_URL is not a valid connection string.");
  }
  if (u.protocol !== "mysql:" && u.protocol !== "mariadb:") throw new DatabaseConfigError("DATABASE_URL must be a mysql:// connection string when DB_PROVIDER is mysql.");
  if (!u.hostname) throw new DatabaseConfigError("DATABASE_URL must name a host.");
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database || database.includes("/")) throw new DatabaseConfigError("DATABASE_URL must name exactly one database (mysql://user:password@host:3306/database).");
  if (!u.username) throw new DatabaseConfigError("DATABASE_URL must include a user name.");
  const names = [...new Set(u.searchParams.keys())];
  if (names.length) throw new DatabaseConfigError(`DATABASE_URL query parameters aren't supported for MySQL (${names.join(", ")}); connection settings are fixed in src/server/db-mysql-config.ts.`);
  const port = u.port ? Number(u.port) : 3306;
  return { host: u.hostname, port, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database };
}

/**
 * Encryption of the connection (MYSQL_TLS, MYSQL_TLS_CA):
 * - "off" (default): no TLS. Only for a private network path (private IP in the same network, or a
 *   Cloud SQL Auth Proxy on 127.0.0.1 that encrypts to the instance itself).
 * - "verify": TLS, with the server's certificate checked against trusted CAs — the system's, or `ca`
 *   (the provider's CA, PEM) — and against the host name in DATABASE_URL (the driver's servername).
 * There is deliberately no mode that skips the certificate check: it would encrypt without knowing
 * who is on the other end.
 */
export const MYSQL_TLS_MODES = ["off", "verify"] as const;
export type MysqlTlsMode = (typeof MYSQL_TLS_MODES)[number];
export type MysqlTls = { mode: "off" } | { mode: "verify"; ca?: string };

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

/**
 * The CA certificate(s) from MYSQL_TLS_CA, as PEM. Literal "\n" escapes (common when a multi-line value
 * is pasted into one environment field) become line breaks. Errors never include the value.
 */
export function parseMysqlTlsCa(value: string): string {
  const pem = value.replace(/\\n/g, "\n").trim();
  if (!PEM_CERTIFICATE.test(pem)) throw new DatabaseConfigError("MYSQL_TLS_CA must be a PEM certificate (-----BEGIN CERTIFICATE----- … -----END CERTIFICATE-----).");
  return `${pem}\n`;
}

/** The TLS setting for MYSQL_TLS / MYSQL_TLS_CA (both already validated by env.ts). */
export function mysqlTlsSetting(mode: MysqlTlsMode, ca: string | undefined): MysqlTls {
  if (mode === "off") return { mode: "off" };
  return ca?.trim() ? { mode: "verify", ca: parseMysqlTlsCa(ca) } : { mode: "verify" };
}

/**
 * The driver pool configuration for a connection (`poolMax` overrides the connection limit; `tls`
 * defaults to off, which adds no `ssl` option at all — the behaviour before TLS support existed).
 */
export function mysqlPoolConfig(connection: MysqlConnection, options: { poolMax?: number; tls?: MysqlTls } = {}): PoolConfig {
  const tls = options.tls ?? { mode: "off" };
  return {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    password: connection.password,
    database: connection.database,
    // Dates are sent and read as UTC by the driver …
    timezone: "+00:00",
    // … and the session itself runs in UTC under READ COMMITTED (a fresh array per pool).
    initSql: [...MYSQL_SESSION_INIT_SQL],
    // UPDATE row counts = rows matched (the driver's default, stated so it can't change silently):
    // the services' conditional updates (`count === 0`) depend on it.
    foundRows: true,
    ...MYSQL_POOL_DEFAULTS,
    connectionLimit: options.poolMax ?? MYSQL_POOL_DEFAULTS.connectionLimit,
    // rejectUnauthorized is the driver's default for an ssl object; stated so it can't change silently.
    // The host name is checked by Node's TLS against the URL's host (mariadb passes it as servername).
    ...(tls.mode === "verify" ? { ssl: tls.ca ? { rejectUnauthorized: true, ca: tls.ca } : { rejectUnauthorized: true } } : {}),
  };
}
