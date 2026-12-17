// Prisma CLI configuration for the MySQL 8.4 schema and migrations.
//
// Separate from the root prisma.config.ts (PostgreSQL). Used through the npm scripts:
//
//   npm run db:generate:mysql   — generate the MySQL client (src/generated/prisma-mysql)
//   npm run db:deploy:mysql     — apply pending migrations (a separate deployment step; never run
//                                 automatically by the web or worker containers)
//   npm run db:status:mysql     — show which migrations are applied / pending
//   npm run db:seed:mysql       — DEVELOPMENT data only (refused unless DB_PROVIDER=mysql, and guarded
//                                 against non-development databases by scripts/db-guard.ts)
//
// The CLI reads only MYSQL_DIRECT_URL (mysql://user:password@host:3306/database), never DATABASE_URL /
// DIRECT_URL, so a MySQL command can't reach the PostgreSQL database by accident. Use an account that
// may change the schema; the application's DATABASE_URL may use a less privileged one.
//
// Connection requirements (see docs/implementation/mysql/SCHEMA_MAPPING.md):
// - the database default collation is utf8mb4_0900_as_ci;
// - the server runs with default_time_zone=+00:00 and a strict sql_mode;
// - the application's MariaDB adapter passes timezone: "+00:00".
import "dotenv/config";
import path from "node:path";
import { defineConfig } from "prisma/config";

const here = import.meta.dirname;

export default defineConfig({
  schema: path.join(here, "schema.prisma"),
  migrations: {
    path: path.join(here, "migrations"),
    // The application's MySQL client and driver (uses DATABASE_URL, like the app); refuses to run when
    // DB_PROVIDER doesn't select MySQL.
    seed: "node scripts/run-ts.mjs --expect-target=mysql --conditions=react-server prisma/seed.ts",
  },
  datasource: {
    url: process.env["MYSQL_DIRECT_URL"],
  },
});
