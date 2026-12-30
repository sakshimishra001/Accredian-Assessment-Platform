/*
 * SSE soak: hold up to ~100 learner notification streams and 5 proctor monitoring streams against
 * the deployed app, reconnecting as a browser's EventSource would, and measure what arrives.
 * Run it in a second terminal while the k6 run is in progress (learner streams need a running
 * attempt; learners who haven't started yet are retried).
 *
 *   LOADTEST_BASE_URL=https://… LOADTEST_PASSWORD=… node loadtest/scripts/sse-soak.mjs --learners 100 --proctors 5 --minutes 30
 *
 * Measured: connections established / refused (by HTTP status), time to the first SNAPSHOT,
 * reconnects, open connections over time, events by type, notification delivery latency (event
 * time → arrival), proctor violation-alert detail latency, and stream errors. Written to
 * loadtest/results/sse-<time>.json.
 *
 * Note: the realtime bus is per server instance; with several Vercel instances an event published
 * on one isn't seen by streams on another — the counts here show how much reaches the streams.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client, sleep } from "./lib.mjs";

const HERE = import.meta.dirname;
const GEN = path.join(HERE, "..", ".generated");
const base = process.env.LOADTEST_BASE_URL;
const password = process.env.LOADTEST_PASSWORD;
if (!base || !password) {
  console.error("Set LOADTEST_BASE_URL and LOADTEST_PASSWORD.");
  process.exit(2);
}
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};
const run = JSON.parse(readFileSync(path.join(GEN, "run.json"), "utf8"));
const { actions } = JSON.parse(readFileSync(path.join(GEN, "actions.json"), "utf8"));
const LEARNERS = Math.min(arg("--learners", 100), run.learners.length);
const PROCTORS = Math.min(arg("--proctors", 5), run.proctors.length);
const END = Date.now() + arg("--minutes", 30) * 60_000;

const m = {
  learnerConnect: [],
  proctorConnect: [],
  snapshotMs: [],
  refused: {},
  reconnects: 0,
  streamErrors: 0,
  events: {},
  notificationDeliveryMs: [],
  violationDetailMs: [],
  violationDetailErrors: 0,
  openSamples: [],
};
let open = 0;
const count = (obj, k) => (obj[k] = (obj[k] ?? 0) + 1);

/** Read one SSE stream until it ends; calls onEvent(type, data). Returns when the server closes it. */
async function readStream(client, url, onEvent, connectBucket) {
  const t0 = Date.now();
  const res = await client.request(url, { headers: { accept: "text/event-stream" } });
  if (res.status !== 200) {
    count(m.refused, String(res.status));
    await res.body?.cancel();
    return false;
  }
  connectBucket.push(Date.now() - t0);
  open++;
  let gotSnapshot = false;
  try {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let type = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) type = line.slice(7);
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        if (block.startsWith(":") || block.startsWith("retry:")) continue;
        if (type === "SNAPSHOT" && !gotSnapshot) {
          gotSnapshot = true;
          m.snapshotMs.push(Date.now() - t0);
        }
        count(m.events, type);
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch {
          // ignore
        }
        await onEvent(type, parsed);
      }
      if (Date.now() > END) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    m.streamErrors++;
  } finally {
    open--;
  }
  return true;
}

async function learnerLoop(email) {
  const c = new Client(base);
  const li = await c.login("/learner/login", actions.learnerLoginAction, { email, password });
  if (!li.ok) return void count(m.refused, "login");
  let attemptId = null;
  while (!attemptId && Date.now() < END) {
    const page = await c.page(`/learner/assessment/${run.assessmentId}`);
    attemptId = (page.html.replace(/\\"/g, '"').match(/"attempt":\{"id":"([a-z0-9]+)"/) ?? [])[1] ?? null;
    if (!attemptId) await sleep(20_000);
  }
  let first = true;
  while (attemptId && Date.now() < END) {
    if (!first) m.reconnects++;
    first = false;
    const ok = await readStream(c, `/api/attempts/${attemptId}/notifications/stream`, (type, data) => {
      if (type === "PROCTOR_NOTIFICATION" && data?.at) m.notificationDeliveryMs.push(Date.now() - Date.parse(data.at));
    }, m.learnerConnect);
    if (!ok) {
      // Refused (attempt ended, too many streams…): stop if the attempt is over, else retry later.
      const page = await c.page(`/learner/assessment/${run.assessmentId}`);
      if (!/"attempt":\{"id":"/.test(page.html.replace(/\\"/g, '"'))) return;
      await sleep(60_000);
    } else await sleep(5_000); // EventSource retry
  }
}

async function proctorLoop(email) {
  const c = new Client(base);
  const pi = await c.login("/login", actions.loginAction, { email, password });
  if (!pi.ok) return void count(m.refused, "login");
  let first = true;
  while (Date.now() < END) {
    if (!first) m.reconnects++;
    first = false;
    await readStream(c, `/api/proctor/assessments/${run.assessmentId}/stream`, async (type, data) => {
      if (type !== "PROCTORING_VIOLATION" || !data?.eventId) return;
      const t0 = Date.now();
      const r = await c.request(`/api/proctor/assessments/${run.assessmentId}/attempts/${data.attemptId}/violations/${data.eventId}`);
      if (r.status === 200) m.violationDetailMs.push(Date.now() - t0);
      else m.violationDetailErrors++;
      await r.body?.cancel();
    }, m.proctorConnect);
    await sleep(5_000);
  }
}

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const stats = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: arr.length ? Math.max(...arr) : null });

async function main() {
  console.log(`SSE soak: ${LEARNERS} learner + ${PROCTORS} proctor streams on ${base} for ${arg("--minutes", 30)} min`);
  const sampler = setInterval(() => {
    m.openSamples.push({ t: new Date().toISOString(), open });
    console.log(`${new Date().toISOString()} open streams: ${open}`);
  }, 10_000);
  const tasks = [];
  for (let i = 0; i < PROCTORS; i++) tasks.push(proctorLoop(run.proctors[i].email));
  // Sign learners in a few at a time (each sign-in is a bcrypt check on the server).
  for (let i = 0; i < LEARNERS; i++) {
    tasks.push(learnerLoop(run.learners[i].email));
    if (i % 10 === 9) await sleep(2_000);
  }
  await Promise.allSettled(tasks);
  clearInterval(sampler);
  const out = {
    finishedAt: new Date().toISOString(),
    learners: LEARNERS,
    proctors: PROCTORS,
    maxOpen: Math.max(0, ...m.openSamples.map((s) => s.open)),
    learnerConnectMs: stats(m.learnerConnect),
    proctorConnectMs: stats(m.proctorConnect),
    firstSnapshotMs: stats(m.snapshotMs),
    refusedByStatus: m.refused,
    reconnects: m.reconnects,
    streamErrors: m.streamErrors,
    eventsByType: m.events,
    notificationDeliveryMs: stats(m.notificationDeliveryMs),
    violationDetailMs: stats(m.violationDetailMs),
    violationDetailErrors: m.violationDetailErrors,
    openSamples: m.openSamples,
  };
  mkdirSync(path.join(HERE, "..", "results"), { recursive: true });
  const file = path.join(HERE, "..", "results", `sse-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ ...out, openSamples: `${out.openSamples.length} samples` }, null, 2));
  console.log(`wrote ${file}`);
}

main().catch((err) => {
  console.error("SSE soak failed:", err);
  process.exit(1);
});
