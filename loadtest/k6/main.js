/*
 * k6 load test — realistic learner, proctor and admin traffic against the deployed platform, using
 * ONLY the LOADTEST run created by scripts/loadtest/seed.ts (loadtest/.generated/run.json) and the
 * action ids discovered by loadtest/scripts/prepare.mjs (loadtest/.generated/actions.json).
 *
 *   k6 run -e BASE_URL=https://… -e PASSWORD=… -e USERS=10 -e PROFILE=quick \
 *          --summary-export loadtest/results/k6-10.json loadtest/k6/main.js
 *
 * Every operation goes through the mechanism the app really uses:
 *  - Server Actions (POST to the page that uses them, `Next-Action` header, React's encoding):
 *    sign-in, start, autosave, clock, proctoring events, submit, proctor notification, extension;
 *  - API routes: presence, evidence (multipart JPEG), notifications (poll, read, SSE stream),
 *    proctor monitoring stream, evidence images;
 *  - pages (HTML): assessment, exam, results, proctor monitoring / attempt, admin assessment.
 * Learners follow loadtest/plan.mjs (answers, violations, submission group, late start); timings
 * follow its profile ("quick" ≈ 8 min for 1–20 users, "full" ≈ 48 min for 50–100 users).
 * Requires k6 ≥ 0.52 (async functions and timers).
 */
import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";
import * as plan from "../plan.mjs";
import { encodeArgs, parseActionResult } from "../scripts/lib.mjs";

const BASE = (__ENV.BASE_URL || "").replace(/\/+$/, "");
const PASSWORD = __ENV.PASSWORD || "";
const run = JSON.parse(open("../.generated/run.json"));
const { actions: A } = JSON.parse(open("../.generated/actions.json"));
const FIX = JSON.parse(open("../.generated/fixtures.json"));
const CAMERA_JPG = open("../.generated/camera.jpg", "b");
const SCREEN_JPG = open("../.generated/screen.jpg", "b");

const USERS = Math.min(Number(__ENV.USERS || 1), run.learners.length);
const PROFILE_NAME = __ENV.PROFILE || (USERS <= 20 ? "quick" : "full");
const P = { ...plan.PROFILES[PROFILE_NAME], ...(__ENV.START_SPREAD ? { startSpreadS: Number(__ENV.START_SPREAD) } : {}) };
const PROCTORS = Math.min(Number(__ENV.PROCTORS || (USERS >= 20 ? 5 : USERS >= 5 ? 2 : 1)), run.proctors.length);
const AID = run.assessmentId;
const T0 = Date.parse(run.startAt);
const WINDOW_END = Date.parse(run.endAt);
const EXAM_PATH = `/learner/assessment/${AID}`;
const MCQS = run.questions.filter((q) => q.kind === "MCQ");
const SAS = run.questions.filter((q) => q.kind === "SA");
const MIN = 60_000;

const maxS = Math.max(120, Math.ceil((T0 + P.endS * 1000 - Date.now()) / 1000) + 420);

export const options = {
  scenarios: {
    learners: { executor: "per-vu-iterations", exec: "learner", vus: USERS, iterations: 1, maxDuration: `${maxS}s` },
    proctors: { executor: "per-vu-iterations", exec: "proctor", vus: PROCTORS, iterations: 1, maxDuration: `${maxS}s` },
    admin: { executor: "per-vu-iterations", exec: "admin", vus: 1, iterations: 1, maxDuration: `${maxS}s` },
  },
  thresholds: {
    login_ms: ["p(95)<2500", "p(99)<5000"],
    assessment_page_ms: ["p(95)<2000", "p(99)<4000"],
    start_ms: ["p(95)<2000", "p(99)<4000"],
    start_fail: ["count==0"],
    save_ms: ["p(95)<800", "p(99)<2000"],
    save_fail: ["count==0"],
    clock_ms: ["p(95)<800", "p(99)<2000"],
    clock_errors: ["rate<0.005"],
    presence_ms: ["p(95)<500", "p(99)<1500"],
    presence_errors: ["rate<0.005"],
    proctoring_event_ms: ["p(95)<800", "p(99)<2000"],
    counted_violation_lost: ["count==0"],
    evidence_ms: ["p(95)<3000", "p(99)<6000"],
    evidence_errors: ["rate<0.01"],
    notification_delivery_ms: ["max<30000"],
    submit_ms: ["p(95)<2000", "p(99)<5000"],
    submit_fail: ["count==0"],
    duplicate_submission: ["count==0"],
    results_ms: ["p(95)<2000", "p(99)<4000"],
    deadline_ok: ["rate==1"],
    unexpected_5xx: ["count==0"],
    request_timeouts: ["count==0"],
    checks: ["rate>0.99"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

// ---------------------------------------------------------------- metrics
const T = (n) => new Trend(n, true);
const loginMs = T("login_ms");
const assessmentPageMs = T("assessment_page_ms");
const startMs = T("start_ms");
const saveMs = T("save_ms");
const clockMs = T("clock_ms");
const presenceMs = T("presence_ms");
const eventMs = T("proctoring_event_ms");
const evidenceMs = T("evidence_ms");
const notifPollMs = T("notification_poll_ms");
const notifDelivery = T("notification_delivery_ms");
const submitMs = T("submit_ms");
const resultsMs = T("results_ms");
const proctorPageMs = T("proctor_page_ms");
const proctorAttemptMs = T("proctor_attempt_page_ms");
const evidenceViewMs = T("evidence_view_ms");
const notifySendMs = T("notification_send_ms");
const extendMs = T("extension_ms");
const autoSubmitLag = T("auto_submit_lag_ms");

const startOk = new Counter("start_ok");
const startFail = new Counter("start_fail");
const startRetried = new Counter("start_retried");
const saveOk = new Counter("save_ok");
const saveFail = new Counter("save_fail");
const saveIgnored = new Counter("save_ignored");
const clockErrors = new Rate("clock_errors");
const presenceErrors = new Rate("presence_errors");
const countedOk = new Counter("counted_violation_ok");
const countedLost = new Counter("counted_violation_lost");
const evidenceOk = new Counter("evidence_uploaded");
const evidenceErrors = new Rate("evidence_errors");
const notifReceived = new Counter("notification_received");
const notifSent = new Counter("notification_sent");
const submitOk = new Counter("submit_ok");
const submitFail = new Counter("submit_fail");
const duplicateSubmission = new Counter("duplicate_submission");
const autoSubmitted = new Counter("auto_submitted");
const deadlineOk = new Rate("deadline_ok");
const unexpected5xx = new Counter("unexpected_5xx");
const timeouts = new Counter("request_timeouts");
const extensionApplied = new Counter("extension_applied_attempts");
const sseOpened = new Counter("sse_streams_opened");
const sseRefused = new Counter("sse_streams_refused");

// ---------------------------------------------------------------- helpers
const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
async function sleepUntil(ts) {
  while (Date.now() < ts) await sleepMs(Math.min(1000, ts - Date.now()));
}
const at = (s) => T0 + s * 1000;
const rand = (a, b) => a + Math.random() * (b - a);
const uuid = () => "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => ((c === "x" ? Math.random() * 16 : (Math.random() * 4) | 8) | 0).toString(16));

function track(res, label) {
  if (res.status >= 500) {
    unexpected5xx.add(1, { op: label });
    console.warn(`5xx ${res.status} on ${label}`);
  }
  if (res.status === 0 || res.error_code === 1050) timeouts.add(1, { op: label });
  return res;
}

/** A Server Action call, as the browser makes it. */
function action(path, name, args, label) {
  const res = track(
    http.post(BASE + path, encodeArgs(args), {
      headers: { "Next-Action": A[name], "Content-Type": "text/plain;charset=UTF-8", Accept: "text/x-component", Origin: BASE },
      tags: { name: label },
      timeout: "30s",
    }),
    label,
  );
  return { res, result: res.status === 200 ? parseActionResult(res.body) : null };
}

/** A login form action (useActionState: [null, FormData]) — multipart, fields prefixed "_1_". */
function loginForm(path, name, email, label) {
  const b = `----lt${uuid().replace(/-/g, "")}`;
  const part = (k, v) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  const body = part("_1_email", email) + part("_1_password", PASSWORD) + part("0", JSON.stringify([null, "$K1"])) + `--${b}--\r\n`;
  const res = track(
    http.post(BASE + path, body, {
      headers: { "Next-Action": A[name], "Content-Type": `multipart/form-data; boundary=${b}`, Accept: "text/x-component", Origin: BASE },
      tags: { name: label },
      timeout: "30s",
      redirects: 0,
    }),
    label,
  );
  const jar = http.cookieJar().cookiesForURL(BASE);
  const ok = !!(jar["__Host-aap_session"] || jar["aap_session"]);
  return { res, ok, result: res.status === 200 ? parseActionResult(res.body) : null };
}

function page(path, label, trend) {
  const res = track(http.get(BASE + path, { tags: { name: label }, timeout: "30s" }), label);
  if (trend) trend.add(res.timings.duration);
  return res;
}

/** Hold an SSE stream the way EventSource does (re-opened when the server ends it). */
function holdStream(path, label, isActive) {
  const open = () => {
    if (!isActive()) return;
    http
      .asyncRequest("GET", BASE + path, null, { headers: { Accept: "text/event-stream" }, tags: { name: label }, timeout: "300s", responseType: "none" })
      .then((res) => {
        if (res.status === 200) sseOpened.add(1, { stream: label });
        else sseRefused.add(1, { stream: label, status: String(res.status) });
        if (isActive()) setTimeout(open, res.status === 200 ? 5000 : 60_000);
      });
  };
  open();
}

// ---------------------------------------------------------------- learner
export async function learner() {
  const i = exec.scenario.iterationInTest + 1;
  const me = run.learners[i - 1];
  const late = plan.startsLate(i, USERS);
  const manual = plan.submitsManually(i);

  await sleepUntil(late ? at(P.lateStartS - 20) : at(-P.loginLeadS + rand(0, P.loginSpreadS)));
  const li = loginForm("/learner/login", "learnerLoginAction", me.email, "login");
  loginMs.add(li.res.timings.duration);
  if (!check(li, { "learner signed in": (r) => r.ok })) {
    startFail.add(1);
    console.error(`learner ${i}: sign-in failed (${li.res.status})`);
    return;
  }
  const intro = page(EXAM_PATH, "assessment page", assessmentPageMs);
  check(intro, { "assessment page 200": (r) => r.status === 200 });

  // Simultaneous start: early learners within startSpreadS of the opening; late ones after the extension.
  await sleepUntil(late ? at(P.lateStartS + rand(0, 10)) : at(2 + rand(0, P.startSpreadS)));
  let st = action(EXAM_PATH, "startAttemptAction", [AID], "start");
  startMs.add(st.res.timings.duration);
  if (!st.result || !st.result.ok) {
    startRetried.add(1);
    console.warn(`learner ${i}: start refused (${st.res.status}: ${st.result && st.result.error}), retrying once`);
    await sleepMs(3000);
    st = action(EXAM_PATH, "startAttemptAction", [AID], "start");
    startMs.add(st.res.timings.duration);
  }
  if (!check(st, { "attempt started": (r) => !!(r.result && r.result.ok && r.result.data && r.result.data.attemptId) })) {
    startFail.add(1);
    console.error(`learner ${i}: could not start (${st.res.status}: ${st.result && st.result.error})`);
    return;
  }
  startOk.add(1);
  const tid = st.result.data.attemptId;
  const startedAt = Date.now();
  page(EXAM_PATH, "exam page", assessmentPageMs);

  // What the deadline should be (the server's own rule): start + 30 min, capped at the window end,
  // + the batch extension once granted (late starters inherit it).
  const baseDeadline = Math.min(startedAt + 30 * MIN, WINDOW_END);
  const extAt = at(P.extAtS);
  const expectedDeadline = (now) => baseDeadline + (late || now > extAt ? plan.EXTENSION_MINUTES * MIN : 0);

  // Camera / screen came on (recorded, never counted).
  for (const eventType of ["CAMERA_CONNECTED", "SCREEN_SHARE_STARTED"]) {
    const e = action(EXAM_PATH, "recordProctoringEventAction", [tid, { eventType }], "proctoring event");
    eventMs.add(e.res.timings.duration);
  }

  let active = true;
  holdStream(`/api/attempts/${tid}/notifications/stream`, "learner stream", () => active);

  // The answer script: every question once (first five MCQs first with another option), then change those five.
  const gap = (late ? P.lateAnswerGapS : P.answerGapS) * 1000;
  const steps = [];
  for (const q of MCQS) steps.push({ q, opt: q.index < plan.CHANGED_MCQS ? plan.mcqFirstOption(i, q.index) : plan.mcqFinalOption(i, q.index) });
  for (const q of SAS) steps.push({ q, text: plan.saText(i, q.index) });
  for (const q of MCQS.slice(0, plan.CHANGED_MCQS)) steps.push({ q, opt: plan.mcqFinalOption(i, q.index) });
  const seq = {};

  // Planned events happen this long after the learner's own start.
  const rel = (s) => startedAt + s * 1000;
  const due = {
    clock: Date.now() + 15_000,
    presence: Date.now(),
    notif: Date.now() + 30_000,
    camera: Date.now() + rand(P.evidenceMinS, P.evidenceMaxS) * 1000,
    screen: Date.now() + rand(P.evidenceMinS, P.evidenceMaxS) * 1000,
    answer: Date.now() + gap,
    focus: plan.doesFocusViolation(i) ? rel(P.focusAtS) : Infinity,
    clipboard: plan.doesClipboardViolation(i) ? rel(P.clipboardAtS) : Infinity,
    blip: plan.doesCameraBlip(i) ? rel(P.cameraBlipAtS) : Infinity,
  };
  const pendingSaves = [];
  const seen = new Set();
  const connectionId = uuid();
  const submitAt = manual ? at(P.spikeAtS + rand(0, P.spikeSpreadS)) : P.autoGroupSubmitAtS ? at(P.autoGroupSubmitAtS + rand(0, 30)) : Infinity;
  let closedByServer = false;

  while (Date.now() < submitAt && Date.now() < at(P.endS) && !closedByServer) {
    const now = Date.now();
    // Within seconds of the deadline the attempt is closing: no presence / evidence (they'd be refused, not errors).
    const open = now < expectedDeadline(now) - 15_000;
    if (now >= due.answer && steps.length) {
      const s = steps.shift();
      const id = s.q.assessmentQuestionId;
      seq[id] = (seq[id] || 0) + 1;
      pendingSaves.push({
        at: now + 2000, // the exam saves 2 s after an edit
        r: s.text !== undefined ? { assessmentQuestionId: id, selectedOptionIds: [], textAnswer: s.text, markedForReview: false, clientSeq: seq[id] } : { assessmentQuestionId: id, selectedOptionIds: [s.q.optionIds[s.opt]], markedForReview: false, clientSeq: seq[id] },
      });
      due.answer = now + gap;
    }
    if (pendingSaves.length && now >= pendingSaves[0].at) {
      const batch = pendingSaves.splice(0, pendingSaves.length).map((p) => p.r);
      const sv = action(EXAM_PATH, "saveResponsesAction", [tid, batch], "autosave");
      saveMs.add(sv.res.timings.duration);
      if (sv.result && sv.result.ok) {
        saveOk.add(batch.length);
        if (sv.result.data.ignored) saveIgnored.add(sv.result.data.ignored);
      } else {
        saveFail.add(batch.length);
        console.error(`learner ${i}: save failed (${sv.res.status}: ${sv.result && sv.result.error})`);
      }
    }
    if (now >= due.clock) {
      const c = action(EXAM_PATH, "attemptClockAction", [tid], "clock");
      clockMs.add(c.res.timings.duration);
      const ok = !!(c.result && c.result.ok);
      clockErrors.add(!ok);
      if (ok) {
        const d = c.result.data;
        if (d.status !== "IN_PROGRESS") closedByServer = true;
        // Skip the half minute around the extension (it is being applied right then).
        else if (Math.abs(now - extAt) > 30_000) deadlineOk.add(Math.abs(d.remainingSeconds * 1000 - (expectedDeadline(now) - now)) <= 60_000);
      }
      due.clock = now + 15_000;
    }
    if (open && now >= due.presence) {
      const pr = track(
        http.post(BASE + `/api/attempts/${tid}/presence`, JSON.stringify({ connectionId, status: { camera: "on", face: null, screen: "sharing" } }), {
          headers: { "Content-Type": "application/json", Origin: BASE },
          tags: { name: "presence" },
          timeout: "30s",
        }),
        "presence",
      );
      presenceMs.add(pr.timings.duration);
      presenceErrors.add(pr.status !== 200);
      due.presence = now + 20_000;
    }
    if (now >= due.notif) {
      const nr = track(http.get(BASE + `/api/attempts/${tid}/notifications`, { tags: { name: "notifications poll" }, timeout: "30s" }), "notifications poll");
      notifPollMs.add(nr.timings.duration);
      if (nr.status === 200) {
        for (const n of (nr.json("data") || [])) {
          if (seen.has(n.id)) continue;
          seen.add(n.id);
          notifReceived.add(1);
          notifDelivery.add(Date.now() - Date.parse(n.sentAt));
          track(http.post(BASE + `/api/attempts/${tid}/notifications/${n.id}/read`, null, { headers: { Origin: BASE }, tags: { name: "notification read" } }), "notification read");
        }
      }
      due.notif = now + 30_000;
    }
    for (const [key, type, file] of [
      ["camera", "CAMERA", CAMERA_JPG],
      ["screen", "SCREEN", SCREEN_JPG],
    ]) {
      if (!open || now < due[key]) continue;
      const ev = track(
        http.post(BASE + `/api/attempts/${tid}/evidence`, { type, file: http.file(file, `${key}.jpg`, "image/jpeg") }, { headers: { Origin: BASE }, tags: { name: "evidence upload" }, timeout: "60s" }),
        "evidence upload",
      );
      evidenceMs.add(ev.timings.duration);
      evidenceErrors.add(ev.status !== 200);
      if (ev.status === 200) evidenceOk.add(1, { type });
      due[key] = now + rand(P.evidenceMinS, P.evidenceMaxS) * 1000;
    }
    if (now >= due.focus) {
      const f = action(EXAM_PATH, "reportFocusLossAction", [tid, uuid()], "proctoring event");
      eventMs.add(f.res.timings.duration);
      if (f.result && f.result.ok && f.result.data.recorded) countedOk.add(1);
      else countedLost.add(1);
      due.focus = Infinity;
    }
    if (now >= due.clipboard) {
      const f = action(EXAM_PATH, "recordProctoringEventAction", [tid, { eventType: "CLIPBOARD_COPY", incidentId: uuid() }], "proctoring event");
      eventMs.add(f.res.timings.duration);
      if (f.result && f.result.ok && f.result.data.recorded) countedOk.add(1);
      else countedLost.add(1);
      due.clipboard = Infinity;
    }
    if (now >= due.blip) {
      for (const eventType of ["CAMERA_DISABLED", "CAMERA_CONNECTED"]) {
        const f = action(EXAM_PATH, "recordProctoringEventAction", [tid, { eventType, incidentId: uuid() }], "proctoring event");
        eventMs.add(f.res.timings.duration);
      }
      due.blip = Infinity;
    }
    await sleepMs(1000);
  }

  if (!closedByServer && Number.isFinite(submitAt)) {
    // Manual submission (the spike: most manual learners within one minute).
    const sb = action(EXAM_PATH, "submitAttemptAction", [tid, []], "submit");
    submitMs.add(sb.res.timings.duration);
    const ok = !!(sb.result && sb.result.ok && (sb.result.data.status === "SUBMITTED" || sb.result.data.status === "AUTO_SUBMITTED"));
    if (ok && sb.result.data.alreadySubmitted) duplicateSubmission.add(1);
    if (check(sb, { "submitted": () => ok })) submitOk.add(1);
    else {
      submitFail.add(1);
      console.error(`learner ${i}: submit failed (${sb.res.status}: ${sb.result && sb.result.error})`);
    }
  } else if (!closedByServer) {
    // Automatic submission: keep the exam's clock running until the server closes the attempt.
    const deadline = expectedDeadline(Date.now());
    while (Date.now() < deadline + 5 * MIN) {
      const c = action(EXAM_PATH, "attemptClockAction", [tid], "clock");
      clockMs.add(c.res.timings.duration);
      clockErrors.add(!(c.result && c.result.ok));
      if (c.result && c.result.ok && c.result.data.status !== "IN_PROGRESS") {
        autoSubmitted.add(1);
        autoSubmitLag.add(Math.max(0, Date.now() - deadline));
        closedByServer = true;
        break;
      }
      await sleepMs(15_000);
    }
    if (!closedByServer) {
      submitFail.add(1);
      console.error(`learner ${i}: not auto-submitted within 5 min of the expected deadline`);
    }
  } else autoSubmitted.add(1);
  active = false;

  // Results (the assessment has short answers, so the learner sees "pending evaluation").
  const r1 = page("/learner/results", "results page", resultsMs);
  const r2 = page(`/learner/results/${tid}`, "result detail", resultsMs);
  check(r1, { "results page 200": (r) => r.status === 200 });
  check(r2, { "result detail 200": (r) => r.status === 200 });
}

// ---------------------------------------------------------------- proctors
export async function proctor() {
  const p = exec.scenario.iterationInTest;
  await sleepUntil(at(-120 + p * 5));
  const li = loginForm("/login", "loginAction", run.proctors[p].email, "proctor login");
  if (!check(li, { "proctor signed in": (r) => r.ok })) return;
  let active = true;
  holdStream(`/api/proctor/assessments/${AID}/stream`, "proctor stream", () => active);
  const monitor = `/proctor/assessments/${AID}`;
  const linkRe = new RegExp(`/proctor/assessments/${AID}/attempts/([a-z0-9]+)`, "g");
  let attempts = [];
  let nextDetail = Date.now() + rand(30, 90) * 1000;
  let notified = p !== 0;

  while (Date.now() < at(P.endS)) {
    const res = page(monitor, "proctor monitoring", proctorPageMs);
    check(res, { "monitoring page 200": (r) => r.status === 200 });
    if (res.status === 200) attempts = [...new Set([...res.body.matchAll(linkRe)].map((m) => m[1]))];
    if (!notified && Date.now() >= at(P.notifyAtS) && attempts.length) {
      for (const tid of attempts.slice(0, 5)) {
        const n = action(`${monitor}/attempts/${tid}`, "sendProctorNotificationAction", [AID, tid, "LOADTEST: please stay on the assessment screen."], "notification send");
        notifySendMs.add(n.res.timings.duration);
        if (n.result && n.result.ok) notifSent.add(1);
      }
      notified = true;
    }
    if (Date.now() >= nextDetail && attempts.length) {
      const tid = attempts[Math.floor(Math.random() * attempts.length)];
      const d = page(`${monitor}/attempts/${tid}`, "proctor attempt page", proctorAttemptMs);
      const ev = d.status === 200 ? d.body.match(new RegExp(`/api/proctor/assessments/${AID}/attempts/${tid}/evidence/([a-z0-9]+)`)) : null;
      if (ev) {
        const img = track(http.get(BASE + ev[0], { tags: { name: "evidence view" }, timeout: "30s" }), "evidence view");
        evidenceViewMs.add(img.timings.duration);
        check(img, { "evidence image opens": (r) => r.status === 200 });
      }
      nextDetail = Date.now() + P.proctorDetailEveryS * 1000;
    }
    // Refresh faster around the extension and the submission spike (what live updates cause).
    const now = Date.now();
    const busy = Math.abs(now - at(P.extAtS)) < 60_000 || (now >= at(P.spikeAtS) && now <= at(P.spikeAtS + P.spikeSpreadS + 120));
    await sleepMs(busy ? rand(10, 15) * 1000 : rand(20, 60) * 1000);
  }
  active = false;
}

// ---------------------------------------------------------------- admin
export async function admin() {
  await sleepUntil(at(P.extAtS - 90));
  const li = loginForm("/login", "loginAction", run.admin.email, "admin login");
  if (!check(li, { "admin signed in": (r) => r.ok })) return;
  page(`/admin/assessments/${AID}`, "admin assessment page");
  await sleepUntil(at(P.extAtS));
  const e = action(`/admin/assessments/${AID}`, "extendAttemptsAction", [AID, { scope: "BATCH", minutes: plan.EXTENSION_MINUTES, reason: "LOADTEST batch extension" }], "batch extension");
  extendMs.add(e.res.timings.duration);
  if (check(e, { "batch extension applied": (r) => !!(r.result && r.result.ok) })) {
    extensionApplied.add(e.result.data.extended);
    console.log(`batch extension: ${e.result.data.extended} running attempts extended, ${e.result.data.skipped} skipped; later starters inherit it`);
  } else console.error(`batch extension failed (${e.res.status}: ${e.result && e.result.error})`);
}

export function setup() {
  if (!BASE || !PASSWORD) throw new Error("Set -e BASE_URL=… and -e PASSWORD=… (the LOADTEST password).");
  const lag = (Date.now() - T0) / 1000;
  if (lag > 120) throw new Error(`This run's assessment opened ${Math.round(lag)} s ago — seed a new run (scripts/loadtest/seed.ts) before starting k6.`);
  console.log(`LOADTEST run ${run.runId}: ${USERS} learners, ${PROCTORS} proctors, profile ${PROFILE_NAME}; opens ${run.startAt}; fixtures ${FIX.CAMERA.bytes} / ${FIX.SCREEN.bytes} bytes`);
}
