# LOADTEST harness — Accredian Assessment Platform

Load and browser tests against the **deployed** platform, using **only dedicated LOADTEST data**.
Nothing here changes the application; nothing here is deployed.

| Tool | What it does |
| --- | --- |
| `scripts/loadtest/seed.ts` | Creates the LOADTEST accounts, course, batch, paper and a fresh LOADTEST assessment per run; writes `loadtest/.generated/run.json` |
| `loadtest/scripts/prepare.mjs` | Discovers the deployed build's Server Action ids (probe accounts only), runs a contract check, writes the evidence JPEG fixtures |
| `loadtest/k6/main.js` | The concurrency test: learners, proctors, admin (k6 ≥ 0.52) |
| `loadtest/scripts/sse-soak.mjs` | ~100 learner + 5 proctor SSE streams; delivery and reconnect metrics |
| `loadtest/playwright/` | Real-browser exam flow, 1 / 5 / 10 / 20 browsers |
| `scripts/loadtest/verify.ts` | After a run: database integrity, deadlines, answers, scores, evidence bytes, authorization probes |
| `scripts/loadtest/cleanup.ts` | Deletes ONLY LOADTEST-marked data (dry run by default) |

## The LOADTEST marker

- users: email `…@loadtest.invalid` **and** name starting `LOADTEST ` (100 learners `lt-learner-001…100`, 5 proctors `lt-proctor-1…5`, `lt-proctor-unassigned`, `lt-admin`, `lt-probe-learner`)
- course code `LOADTEST`; batches `LOADTEST Batch` / `LOADTEST Probe Batch`; paper `LOADTEST Paper`
- questions starting `[LOADTEST] ` created by the LOADTEST admin
- assessments `LOADTEST Assessment <run>` and `LOADTEST Probe Assessment`, in the LOADTEST course, created by the LOADTEST admin
- attempts, answers, events, notifications, evidence, extensions: only through those assessments

Cleanup deletes nothing else, and stops without deleting if a LOADTEST assessment involves any non-LOADTEST learner.

## One-time setup

1. **k6** (≥ 0.52): `winget install k6 --source winget` (or `choco install k6`).
2. **Playwright** (only for browser tests): `npm --prefix loadtest install` then `npx --prefix loadtest playwright install chromium`.
3. Create **`.env.loadtest`** in the repository root (git-ignored):

   ```
   LOADTEST_BASE_URL=https://accredian-assessment-platform.vercel.app
   LOADTEST_PASSWORD=<a long random password, ≥ 12 characters — the password of every LOADTEST account>
   ```

   For cleanup of evidence images only, also add the deployed app's storage settings (same values as in Vercel):
   `STORAGE_DRIVER=supabase`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_STORAGE_BUCKET` / `SUPABASE_EVIDENCE_BUCKET` if production sets them.

## Every run (one stage at a time)

Each run uses a **new** LOADTEST assessment (one attempt per learner per assessment). Start k6 **before** the assessment opens (the seed opens it ~5 minutes later; k6 refuses if it opened more than 2 minutes ago).

```powershell
npm run loadtest:seed -- --confirm      # new run assessment; opens in ~5 min
npm run loadtest:prepare                # action ids of the deployed build + contract check + fixtures
k6 run -e BASE_URL=<LOADTEST_BASE_URL> -e PASSWORD=<LOADTEST_PASSWORD> -e USERS=<N> -e PROFILE=<quick|full> --summary-export loadtest/results/k6-<N>.json loadtest/k6/main.js
npm run loadtest:verify -- --users <N> --profile <quick|full> --k6-summary loadtest/results/k6-<N>.json
```

| Stage | k6 | Duration |
| --- | --- | --- |
| 1 user smoke | `-e USERS=1 -e PROFILE=quick` | ~8 min |
| 5 users | `-e USERS=5 -e PROFILE=quick` | ~8 min |
| 10 users | `-e USERS=10 -e PROFILE=quick` | ~8 min |
| 20 users | `-e USERS=20 -e PROFILE=quick` | ~8 min |
| 50 users | `-e USERS=50 -e PROFILE=full` | ~48 min |
| 100 users | `-e USERS=100 -e PROFILE=full` | ~48 min |

Optional, in a second terminal ~1 minute after the assessment opens (needs running attempts):
`npm run loadtest:sse -- --learners <N> --proctors <P> --minutes <M>`

Browser tests (their own run: seed again first):

```powershell
npm run loadtest:seed -- --confirm
$env:BROWSERS=5; npm --prefix loadtest run pw     # 1, 5, 10 or 20
```

## What a run does

**Learners** (`loadtest/plan.mjs`, deterministic per learner): sign in → assessment page → **simultaneous start** (all early learners within 30 s / 45 s of the opening) → exam page → camera/screen notices → answers every 6 s (quick) / 60 s (full), first five MCQs changed later → **autosave** 2 s after each change → **clock** every 15 s → **presence** every 20 s → **notification** poll every 30 s + held SSE stream → **evidence** camera and screen every 70–100 s (quick) / 3–5 min (full) → planned violations (focus, clipboard — counted; camera blip — not counted) → **submit**: 70 % manually within one minute (the spike), 30 % automatically at the deadline (full) → results pages.

**Batch extension**: the admin applies +10 min (BATCH) at 2.5 min (quick) / 20 min (full). Learners running then must receive it; 10 % of learners start **after** it and must inherit it. k6 checks each learner's server clock against the expected deadline; verify checks the stored deadline exactly.

**Proctors** (1, 2 or 5 by size): monitoring page every 20–60 s (10–15 s around the extension and the spike), held SSE stream, an attempt page and an evidence image every few minutes, notifications to five learners, completed attempts after the spike.

## Thresholds (k6 fails the run when crossed)

| Operation | p95 | p99 | Other |
| --- | --- | --- | --- |
| login | < 2.5 s | < 5 s | |
| assessment page / start | < 2 s | < 4 s | `start_fail` = 0 |
| autosave | < 800 ms | < 2 s | `save_fail` = 0 |
| clock | < 800 ms | < 2 s | errors < 0.5 % |
| presence | < 500 ms | < 1.5 s | errors < 0.5 % |
| proctoring event | < 800 ms | < 2 s | `counted_violation_lost` = 0 |
| evidence | < 3 s | < 6 s | errors < 1 % |
| notifications | | | delivery max < 30 s |
| submit | < 2 s | < 5 s | `submit_fail` = 0, `duplicate_submission` = 0 |
| results | < 2 s | < 4 s | |
| deadlines | | | `deadline_ok` = 100 % |
| any | | | `unexpected_5xx` = 0, `request_timeouts` = 0 |

`verify` then fails the run on: a learner without an attempt, missing/duplicate submission, wrong status, lost/wrong answer, wrong deadline or extension, lost/extra counted violation, wrong objective score, evidence of the wrong size or with different bytes, or any authorization probe that isn't refused.

## Cleanup

```powershell
npm run loadtest:cleanup                       # dry run: lists what would be deleted
npm run loadtest:cleanup -- --confirm          # deletes ONLY LOADTEST data
npm run loadtest:cleanup -- --confirm --keep-base   # deletes runs, keeps accounts/course/batch/paper
```

## Known limits

- **Results visibility**: "Immediately" is only allowed for objective-only assessments; this one has 2 short answers, so learner results show "pending evaluation". `verify` checks the objective scores server-side instead.
- **Fullscreen** is off (k6 has no browser). **Camera / face / screen-sharing devices** are only exercised by the Playwright tests (fake camera, auto-selected screen); k6 sends the real evidence uploads and notices.
- **Realtime** is per server instance: on Vercel, presence and SSE events may not reach a dashboard/stream on another instance — the SSE soak measures how much arrives; polling remains the safety net.
- **Action ids** change with every deployment: always run `loadtest:prepare` after deploying.
- **Audit-log** entries created by the test are kept (append-only); their LOADTEST actor becomes empty after cleanup.
