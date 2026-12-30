// Follow-up pg-boss tests (throwaway local PostgreSQL). Prints PASS/FAIL only.
import fs from "node:fs";
import pg from "pg";
import { PgBoss } from "pg-boss";

const c = JSON.parse(fs.readFileSync(new URL("./pg-conn.json", import.meta.url), "utf8"));
const connString = `postgresql://${c.user}:${encodeURIComponent(c.password)}@${c.host}:${c.port}/${c.database}`;
const admin = new pg.Client({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
await admin.connect();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out: { name: string; ok: boolean; detail: string }[] = [];
const record = (name: string, ok: boolean, detail = "") => {
  out.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const boss = new PgBoss({ connectionString: connString, max: 4, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 } as never);
boss.on("error", (e: Error) => console.error("boss error:", e.message.slice(0, 160)));
await boss.start();

// T5b: singletonKey + 'exclusive' policy suppresses duplicates while one is queued/active
await boss.createQueue("spike-exclusive", { policy: "exclusive" } as never);
const a = await boss.send("spike-exclusive", { n: 1 }, { singletonKey: "attempt-123" });
const b = await boss.send("spike-exclusive", { n: 2 }, { singletonKey: "attempt-123" });
const d = await boss.send("spike-exclusive", { n: 3 }, { singletonKey: "attempt-456" });
record("T5b policy=exclusive + singletonKey suppresses duplicates per key", !!a && b === null && !!d, `same key second=${b === null ? "null" : "id"}, other key=${d ? "id" : "null"}`);

// T8b: abandoned (fetched, never completed) job is expired and retried by supervision
await boss.createQueue("spike-expire2", { retryLimit: 2, retryDelay: 0, expireInSeconds: 2 } as never);
await boss.send("spike-expire2", { kind: "abandon" });
const [job] = await boss.fetch("spike-expire2");
let state = "";
let retries = 0;
const t0 = Date.now();
for (let i = 0; i < 60; i++) {
  await sleep(1000);
  const row = (await admin.query(`SELECT state, retry_count FROM pgboss.job WHERE name = 'spike-expire2' LIMIT 1`)).rows[0];
  state = row?.state;
  retries = row?.retry_count ?? 0;
  if (retries >= 1) break;
}
record("T8b abandoned job is expired and returned to retry", !!job && retries >= 1, `state=${state}, retry_count=${retries}, after ~${Math.round((Date.now() - t0) / 1000)} s`);

await boss.stop({ graceful: true, timeout: 5000 });
await admin.end();
fs.writeFileSync(new URL("./spike-db2-results.json", import.meta.url), JSON.stringify({ node: process.version, out }, null, 2));
process.exit(0);
