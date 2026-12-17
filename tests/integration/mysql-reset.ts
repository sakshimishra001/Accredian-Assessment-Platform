import * as mariadb from "mariadb";
import { mysqlConnectionFromUrl } from "../../src/server/db-mysql-config";
import { checkConnectedMysqlTestDatabase } from "./test-database-guard";

/*
 * Emptying the MySQL 8.4 integration test database (the MySQL counterpart of the PostgreSQL
 * `TRUNCATE … CASCADE` in helpers.ts). Always on its own short-lived connection — never the app's pool —
 * so the relaxed FOREIGN_KEY_CHECKS of this session ends with it and can't leak into a pooled
 * connection a test then uses. Before anything is deleted, the connection must report DATABASE() =
 * assessment_test on MySQL 8.4 (checkConnectedMysqlTestDatabase). Never prints the URL.
 */

/** The tables helpers.ts resetDatabase names in its PostgreSQL TRUNCATE (same list, same order). */
export const RESET_TABLES = [
  "paper_questions", "paper_sections", "question_papers", "exam_credentials", "assessment_candidates", "assessment_questions", "assessments", "question_options", "questions",
  "audit_logs", "batch_members", "batches", "courses", "sessions", "users",
  "stored_files", "paper_question_materials", "answer_attachments", "communication_templates", "assessment_communication_settings", "communication_logs",
  "password_tokens",
] as const;

const IDENTIFIER = /^[A-Za-z0-9_]+$/;

type Scope =
  /** Exactly what PostgreSQL's TRUNCATE … CASCADE empties: RESET_TABLES and every table that references them, transitively. */
  | "reset"
  /** Every table except Prisma's migration history (a fresh start before a run). */
  | "all";

async function withVerifiedConnection<T>(url: string, fn: (conn: mariadb.Connection) => Promise<T>): Promise<T> {
  const { host, port, user, password, database } = mysqlConnectionFromUrl(url);
  const conn = await mariadb.createConnection({ host, port, user, password, database, connectTimeout: 10_000 });
  try {
    const [server] = (await conn.query("SELECT DATABASE() AS `database`, VERSION() AS `version`")) as { database: string | null; version: string }[];
    checkConnectedMysqlTestDatabase(server, process.env.NODE_ENV);
    return await fn(conn);
  } finally {
    await conn.end().catch(() => conn.destroy());
  }
}

/** Connect and check DATABASE() / VERSION() only (before migrations are applied). */
export async function verifyMysqlTestServer(url: string): Promise<void> {
  await withVerifiedConnection(url, async () => undefined);
}

/** Tables to empty, children before parents where possible (FOREIGN_KEY_CHECKS is off anyway). Cached per process. */
const cache = new Map<Scope, string[]>();

async function tablesFor(conn: mariadb.Connection, scope: Scope): Promise<string[]> {
  const cached = cache.get(scope);
  if (cached) return cached;
  const all = ((await conn.query(
    "SELECT TABLE_NAME AS `name` FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
  )) as { name: string }[]).map((r) => r.name);
  let tables: string[];
  if (scope === "all") {
    tables = all.filter((t) => t !== "_prisma_migrations");
  } else {
    const missing = RESET_TABLES.filter((t) => !all.includes(t));
    if (missing.length) throw new Error(`MySQL test database is missing tables (${missing.join(", ")}): are the migrations applied?`);
    const fks = (await conn.query(
      "SELECT TABLE_NAME AS `child`, REFERENCED_TABLE_NAME AS `parent` FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()",
    )) as { child: string; parent: string }[];
    const set = new Set<string>(RESET_TABLES);
    for (let grew = true; grew; ) {
      grew = false;
      for (const { child, parent } of fks) {
        if (set.has(parent) && !set.has(child)) {
          set.add(child);
          grew = true;
        }
      }
    }
    tables = [...set].sort();
  }
  for (const t of tables) if (!IDENTIFIER.test(t)) throw new Error(`Unexpected table name in the MySQL test database: ${JSON.stringify(t)}`);
  cache.set(scope, tables);
  return tables;
}

/** The tables a reset of `scope` empties (read-only; for checks and reports). */
export async function listMysqlTestTables(url: string, scope: Scope): Promise<string[]> {
  return withVerifiedConnection(url, (conn) => tablesFor(conn, scope));
}

/** Empty the MySQL test database (see Scope). DELETE, not TRUNCATE: like PostgreSQL's TRUNCATE without RESTART IDENTITY, and fast on small tables. */
export async function emptyMysqlTestDatabase(url: string, scope: Scope): Promise<string[]> {
  return withVerifiedConnection(url, async (conn) => {
    const tables = await tablesFor(conn, scope);
    await conn.query("SET SESSION FOREIGN_KEY_CHECKS = 0");
    for (const t of tables) await conn.query(`DELETE FROM \`${t}\``);
    await conn.query("SET SESSION FOREIGN_KEY_CHECKS = 1");
    return tables;
  });
}
