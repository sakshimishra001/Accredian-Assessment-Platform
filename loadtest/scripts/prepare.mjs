/*
 * Prepare a load-test run against the deployed app (no load is generated here):
 *  1. discover the deployed build's Server Action ids from its own pages and bundles — using only
 *     the LOADTEST probe accounts and the LOADTEST probe assessment (never the run's learners);
 *  2. contract check: call real actions / routes once on the probe attempt (clock, presence) and
 *     confirm the encoding and response parsing work against this build;
 *  3. write the evidence fixtures (JPEGs) and their SHA-256 hashes.
 * Output: loadtest/.generated/actions.json, camera.jpg, screen.jpg, fixtures.json.
 *
 *   LOADTEST_BASE_URL=https://… LOADTEST_PASSWORD=… node loadtest/scripts/prepare.mjs
 *
 * Re-run after every deployment (action ids change with each build).
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client, discoverActions, propActionIds, sleep } from "./lib.mjs";

const HERE = import.meta.dirname;
const GEN = path.join(HERE, "..", ".generated");
const base = process.env.LOADTEST_BASE_URL;
const password = process.env.LOADTEST_PASSWORD;
if (!base || !password) {
  console.error("Set LOADTEST_BASE_URL and LOADTEST_PASSWORD.");
  process.exit(2);
}
const run = JSON.parse(readFileSync(path.join(GEN, "run.json"), "utf8"));

const REQUIRED = {
  learnerLoginAction: "/learner/login",
  loginAction: "/login",
  startAttemptAction: "learner",
  saveResponsesAction: "learner",
  submitAttemptAction: "learner",
  attemptClockAction: "learner",
  recordProctoringEventAction: "learner",
  reportFocusLossAction: "learner",
  sendProctorNotificationAction: "proctor-attempt",
  extendAttemptsAction: "admin-assessment",
};

const found = {};
const take = (map) => Object.assign(found, Object.fromEntries(Object.entries(map).filter(([k]) => k in REQUIRED)));

async function loginPageAction(client, pathName, name) {
  const { html } = await client.page(pathName);
  take(await discoverActions(client, html));
  if (!found[name]) {
    const ids = propActionIds(html);
    if (ids.length !== 1) throw new Error(`Couldn't identify ${name} on ${pathName} (${ids.length} candidate ids).`);
    found[name] = ids[0];
  }
}

async function main() {
  mkdirSync(GEN, { recursive: true });
  mkdirSync(path.join(HERE, "..", "results"), { recursive: true });
  const anon = new Client(base);
  await loginPageAction(anon, "/learner/login", "learnerLoginAction");
  await loginPageAction(anon, "/login", "loginAction");

  // Probe learner: open the probe assessment; start an attempt there if none is running.
  const probeId = run.probe.assessmentId;
  const learner = new Client(base);
  const li = await learner.login("/learner/login", found.learnerLoginAction, { email: run.probe.learnerEmail, password });
  if (!li.ok) throw new Error(`Probe learner sign-in failed (HTTP ${li.status}): ${JSON.stringify(li.result)}`);
  const examPath = `/learner/assessment/${probeId}`;
  let page = await learner.page(examPath);
  take(await discoverActions(learner, page.html));
  if (!found.saveResponsesAction) {
    for (let tries = 0; ; tries++) {
      const r = await learner.action(examPath, found.startAttemptAction, [probeId]);
      if (r.result?.ok) break;
      if (tries >= 20) throw new Error(`Probe attempt couldn't start: ${JSON.stringify(r.result)} (HTTP ${r.status})`);
      console.log(`probe assessment not open yet (${r.result?.error ?? r.status}); retrying in 15 s…`);
      await sleep(15_000);
    }
    page = await learner.page(examPath);
    take(await discoverActions(learner, page.html));
  }
  const attemptId = (page.html.replace(/\\"/g, '"').match(/"attempt":\{"id":"([a-z0-9]+)"/) ?? [])[1];

  // Probe proctor (proctor 1 is assigned to the probe): the attempt page carries the notification action.
  const proctor = new Client(base);
  const pi = await proctor.login("/login", found.loginAction, { email: run.proctors[0].email, password });
  if (!pi.ok) throw new Error(`Probe proctor sign-in failed (HTTP ${pi.status}).`);
  const mon = await proctor.page(`/proctor/assessments/${probeId}`);
  const link = mon.html.match(new RegExp(`/proctor/assessments/${probeId}/attempts/([a-z0-9]+)`));
  if (link) take(await discoverActions(proctor, (await proctor.page(link[0])).html));

  // Admin: the live-control panel (an active assessment) carries the extension action.
  const admin = new Client(base);
  const ai = await admin.login("/login", found.loginAction, { email: run.admin.email, password });
  if (!ai.ok) throw new Error(`Admin sign-in failed (HTTP ${ai.status}).`);
  take(await discoverActions(admin, (await admin.page(`/admin/assessments/${probeId}`)).html));

  const missing = Object.keys(REQUIRED).filter((k) => !found[k]);
  if (missing.length) throw new Error(`Action ids not found on the deployed build: ${missing.join(", ")}`);

  // Contract check on the probe attempt: a real action and a real route, parsed as k6 will.
  const contract = {};
  if (attemptId) {
    const clock = await learner.action(examPath, found.attemptClockAction, [attemptId]);
    contract.clock = { status: clock.status, ok: clock.result?.ok === true, attemptStatus: clock.result?.data?.status };
    const presence = await learner.request(`/api/attempts/${attemptId}/presence`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: randomUUID(), status: { camera: "on", face: null, screen: "sharing" } }),
    });
    contract.presence = { status: presence.status };
    if (!contract.clock.ok) throw new Error(`Contract check failed — the clock action didn't parse: ${clock.text.slice(0, 300)}`);
  } else contract.note = "probe attempt id not found in the page; contract check skipped";

  writeFileSync(path.join(GEN, "actions.json"), JSON.stringify({ discoveredAt: new Date().toISOString(), baseUrl: base, actions: found, contract }, null, 2));
  writeFixtures();
  console.log("actions:", Object.fromEntries(Object.entries(found).map(([k, v]) => [k, `${v.slice(0, 10)}…`])));
  console.log("contract:", contract);
  console.log("wrote loadtest/.generated/actions.json and fixtures");
}

/*
 * Evidence fixtures: a minimal valid JPEG (SOI, JFIF, tables, a 1×1 frame, EOI) padded with JPEG
 * comment segments to realistic sizes. The server checks the JPEG signature and the size limit;
 * the hashes let verify detect any corruption.
 */
const TINY_JPEG = Buffer.from(
  "FFD8FFE000104A46494600010101004800480000FFDB004300030202020202030202020303030304060404040404080606050609080A0A090809090A0C0F0C0A0B0E0B09090D110D0E0F101011100A0C12131210130F101010FFC9000B080001000101011100FFCC000600101005FFDA0008010100003F00D2CF20FFD9",
  "hex",
);
function paddedJpeg(target, seed) {
  const head = TINY_JPEG.subarray(0, 20); // SOI + APP0
  const tail = TINY_JPEG.subarray(20);
  const parts = [head];
  let size = TINY_JPEG.length;
  let n = 0;
  while (size < target) {
    const len = Math.min(65533, target - size);
    const seg = Buffer.alloc(len + 4);
    seg[0] = 0xff;
    seg[1] = 0xfe;
    seg.writeUInt16BE(len + 2, 2);
    // Deterministic, non-repeating filler (avoids 0xFF so no segment marker appears inside).
    let x = seed + n * 7919;
    for (let i = 4; i < seg.length; i++) {
      x = (x * 1103515245 + 12345) >>> 0;
      seg[i] = (x >>> 16) % 0xfe;
    }
    parts.push(seg);
    size += seg.length;
    n++;
  }
  parts.push(tail);
  return Buffer.concat(parts);
}
function writeFixtures() {
  const out = {};
  for (const [name, size, seed] of [
    ["camera", 50_000, 11],
    ["screen", 180_000, 23],
  ]) {
    const buf = paddedJpeg(size, seed);
    writeFileSync(path.join(GEN, `${name}.jpg`), buf);
    out[name.toUpperCase()] = { file: `${name}.jpg`, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
  }
  writeFileSync(path.join(GEN, "fixtures.json"), JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error("prepare failed:", err.message);
  process.exit(1);
});
