// Phase 3A feasibility tests against a THROWAWAY local PostgreSQL (never production).
// Prints PASS/FAIL lines only; never prints credentials.
import fs from "node:fs";
import net from "node:net";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PgBoss, fromPrisma } from "pg-boss";
import { PrismaClient } from "./generated/prisma/client.ts";

const c = JSON.parse(fs.readFileSync(new URL("./pg-conn.json", import.meta.url), "utf8"));
const results: { name: string; ok: boolean; detail: string }[] = [];
const record = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connString = `postgresql://${c.user}:${encodeURIComponent(c.password)}@${c.host}:${c.port}/${c.database}`;

// --- Setup table (no Prisma migrate; plain SQL) ---
const admin = new pg.Client({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
await admin.connect();
await admin.query(`DROP TABLE IF EXISTS "Item"; CREATE TABLE "Item" (id text PRIMARY KEY, label text NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT now());`);

// --- T1: PrismaPg over an existing pg.Pool whose connections come from a custom `stream` factory ---
// The Cloud SQL Node connector's getOptions() returns { stream: () => tlsSocket }. Here a plain TCP
// socket stands in for the connector's TLS socket, to verify the Prisma + pg.Pool + stream path.
let streamCalls = 0;
const pool = new pg.Pool({
  user: c.user,
  password: c.password,
  database: c.database,
  max: 5,
  idleTimeoutMillis: 5000,
  stream: () => {
    streamCalls++;
    // Mirrors @google-cloud/cloud-sql-connector socket.js:114-118: an already-dialled socket whose
    // connect() is a no-op, because pg calls stream.connect() itself.
    const s = net.connect({ host: c.host, port: c.port });
    (s as unknown as { connect: () => net.Socket }).connect = () => s;
    return s;
  },
} as pg.PoolConfig);
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
try {
  const rows = await prisma.$queryRaw<{ one: number }[]>`SELECT 1::int AS one`;
  record("T1 PrismaPg(pg.Pool) with custom stream factory", rows[0]?.one === 1 && streamCalls > 0, `stream factory calls=${streamCalls}`);
} catch (e) {
  record("T1 PrismaPg(pg.Pool) with custom stream factory", false, (e as Error).message.slice(0, 160));
}

// --- T2: pool max caps connections under concurrent load ---
await Promise.all(Array.from({ length: 40 }, () => prisma.$queryRaw`SELECT 1::int AS one FROM pg_sleep(0.05)`));
const peak = await admin.query(
  `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND usename = $2 AND pid <> pg_backend_pid() AND application_name = ''`,
  [c.database, c.user],
);
record("T2 pool max=5 bounds connections (40 concurrent queries)", streamCalls <= 5, `connections opened via factory=${streamCalls}, idle backends now=${peak.rows[0].n}`);

// --- pg-boss setup (own pool, as the worker would) ---
const boss = new PgBoss({ connectionString: connString, max: 5 });
boss.on("error", (e: Error) => console.error("boss error:", e.message.slice(0, 160)));
await boss.start();
const Q = "spike-q";
await boss.createQueue(Q, { retryLimit: 2, retryDelay: 1, retryBackoff: false, expireInSeconds: 5 });
const countJobs = async (where = "") =>
  (await admin.query(`SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 ${where}`, [Q])).rows[0].n as number;

// --- T3: enqueue inside a committed Prisma interactive transaction ---
const before = await countJobs();
await prisma.$transaction(async (tx) => {
  await tx.item.create({ data: { label: "committed" } });
  await boss.send(Q, { kind: "commit" }, { db: fromPrisma(tx) });
});
const afterCommit = await countJobs();
const items1 = await prisma.item.count({ where: { label: "committed" } });
record("T3 send() via fromPrisma(tx) commits with the business row", afterCommit === before + 1 && items1 === 1, `jobs ${before}→${afterCommit}, items=${items1}`);

// --- T4: rollback removes both ---
try {
  await prisma.$transaction(async (tx) => {
    await tx.item.create({ data: { label: "rolledback" } });
    await boss.send(Q, { kind: "rollback" }, { db: fromPrisma(tx) });
    throw new Error("force rollback");
  });
} catch {}
const afterRollback = await countJobs();
const items2 = await prisma.item.count({ where: { label: "rolledback" } });
record("T4 rollback discards both the job and the business row", afterRollback === afterCommit && items2 === 0, `jobs ${afterCommit}→${afterRollback}, items=${items2}`);

// --- T5: singletonKey de-duplicates while the first job is queued ---
const id1 = await boss.send(Q, { kind: "dup" }, { singletonKey: "attempt-123" });
const id2 = await boss.send(Q, { kind: "dup" }, { singletonKey: "attempt-123" });
record("T5 singletonKey suppresses a duplicate queued job", !!id1 && id2 === null, `first=${id1 ? "id" : "null"} second=${id2 === null ? "null" : "id"}`);

// --- T6: retries after a handler failure, then completes ---
const R = "spike-retry";
await boss.createQueue(R, { retryLimit: 2, retryDelay: 1 });
let attempts = 0;
await boss.work(R, { pollingIntervalSeconds: 0.5 }, async () => {
  attempts++;
  if (attempts === 1) throw new Error("transient failure");
});
await boss.send(R, { kind: "retry" });
for (let i = 0; i < 40 && attempts < 2; i++) await sleep(250);
await sleep(1500);
const retryState = (await admin.query(`SELECT state, retry_count FROM pgboss.job WHERE name = $1 ORDER BY created_on DESC LIMIT 1`, [R])).rows[0];
record("T6 failed job is retried and completes", attempts >= 2 && retryState?.state === "completed", `handler runs=${attempts}, state=${retryState?.state}, retry_count=${retryState?.retry_count}`);

// --- T7: worker concurrency is bounded (localConcurrency) ---
const C = "spike-conc";
await boss.createQueue(C);
let active = 0;
let maxActive = 0;
let done = 0;
await boss.work(C, { pollingIntervalSeconds: 0.5, localConcurrency: 2 } as never, async () => {
  active++;
  maxActive = Math.max(maxActive, active);
  await sleep(300);
  active--;
  done++;
});
await boss.insert(C, Array.from({ length: 8 }, (_, i) => ({ data: { i } })));
for (let i = 0; i < 60 && done < 8; i++) await sleep(250);
record("T7 localConcurrency=2 bounds parallel handlers", done === 8 && maxActive <= 2, `done=${done}, maxActive=${maxActive}`);

// --- T8: a job abandoned by a crashed worker is retried after expiry ---
const X = "spike-expire";
await boss.createQueue(X, { retryLimit: 2, retryDelay: 0, expireInSeconds: 2 });
await boss.send(X, { kind: "abandon" });
const [fetched] = await boss.fetch(X);
const fetchedOk = !!fetched;
// Simulate a crash: never complete the fetched job. Wait past expiry + maintenance.
let recovered = false;
for (let i = 0; i < 40 && !recovered; i++) {
  await sleep(1000);
  const row = (await admin.query(`SELECT state, retry_count FROM pgboss.job WHERE name = $1 LIMIT 1`, [X])).rows[0];
  if (row && (row.state === "retry" || row.state === "created") && row.retry_count >= 1) recovered = true;
}
record("T8 expired (abandoned) job returns to retry", fetchedOk && recovered, recovered ? "returned to retry within 40 s" : "not observed within 40 s (maintenance interval may be longer)");

// --- Schema ownership ---
const schemas = (await admin.query(`SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'pgboss'`)).rows;
record("T9 pg-boss created its own schema at start()", schemas.length === 1, `schema=pgboss`);

await boss.stop({ graceful: true, timeout: 5000 });
await prisma.$disconnect();
await pool.end().catch(() => {});
await admin.end();
fs.writeFileSync(new URL("./spike-db-results.json", import.meta.url), JSON.stringify({ node: process.version, results }, null, 2));
console.log(`node ${process.version}; ${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(0);
