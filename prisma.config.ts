// Prisma CLI configuration — MySQL 8.4, the application's database (prisma/schema.prisma and
// prisma/migrations). Used through the npm scripts:
//
//   npm run db:generate  — generate the Prisma client (src/generated/prisma)
//   npm run db:deploy    — apply pending migrations (a separate deployment step; never run
//                          automatically by the web or worker containers)
//   npm run db:status    — show which migrations are applied / pending
//   npm run db:seed      — DEVELOPMENT data only (guarded against non-development databases by
//                          scripts/db-guard.ts)
//
// The CLI reads only MYSQL_DIRECT_URL (mysql://user:password@host:3306/database), never DATABASE_URL /
// DIRECT_URL. Use an account that may change the schema; the application's DATABASE_URL may use a less
// privileged one.
//
// Connection requirements (see docs/implementation/mysql/SCHEMA_MAPPING.md):
// - the database default collation is utf8mb4_0900_as_ci;
// - the server runs with default_time_zone=+00:00 and a strict sql_mode;
// - the application's MariaDB adapter passes timezone: "+00:00".
import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    // The application's client and driver (uses DATABASE_URL, like the app).
    seed: "tsx --conditions=react-server prisma/seed.ts",
  },
  datasource: {
    url: process.env["MYSQL_DIRECT_URL"],
  },
});
