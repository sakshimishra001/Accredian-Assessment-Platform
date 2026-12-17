// Throwaway local PostgreSQL for Phase 3A feasibility tests ONLY.
// No project .env is read. Random credentials, port 55432, data dir inside this spike folder.
// Credentials are written to ./pg-conn.json (local, never printed).
import EmbeddedPostgres from "../pg/node_modules/embedded-postgres/dist/index.js";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const conn = { host: "127.0.0.1", port: 55432, user: "spike", password: randomBytes(18).toString("hex"), database: "spike3a" };
const pg = new EmbeddedPostgres({
  databaseDir: path.join(here, "pgdata"),
  user: conn.user,
  password: conn.password,
  port: conn.port,
  persistent: false,
  postgresFlags: ["-c", "max_connections=60"],
  onLog: () => {},
  onError: (e) => console.error("pg:", String(e).slice(0, 200)),
});
await pg.initialise();
await pg.start();
await pg.createDatabase(conn.database);
fs.writeFileSync(path.join(here, "pg-conn.json"), JSON.stringify(conn));
console.log(`READY local throwaway postgres on 127.0.0.1:${conn.port} db=${conn.database}`);
const stop = async () => { await pg.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 1 << 30);
