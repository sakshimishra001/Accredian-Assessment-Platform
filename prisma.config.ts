import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    // The application's PostgreSQL client and driver; refuses to run when DB_PROVIDER selects MySQL.
    seed: "node scripts/run-ts.mjs --expect-target=postgresql --conditions=react-server prisma/seed.ts",
  },
  datasource: {
    url: process.env["DIRECT_URL"],
  },
});
