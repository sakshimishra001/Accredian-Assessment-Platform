/*
 * LOADTEST plan — the deterministic behaviour of every simulated learner, shared by the k6 script
 * (which performs it) and scripts/loadtest/verify.ts (which checks the database against it).
 * Pure functions, no dependencies: it runs unchanged in k6, Node and Vitest.
 *
 * Learners are numbered 1…200 (any count works: every rule is modulo-based). The rules:
 *  - answers: MCQ q (0-based) gets option (7·i + 3·q) mod 4; short answer q gets a fixed text.
 *    The first five MCQs are first answered with a different option and changed later
 *    (answer changes are exercised; the final answer is the one above).
 *  - counted violations: FOCUS_LOST when i mod 5 = 1, CLIPBOARD_COPY when i mod 4 = 2.
 *  - observations (never counted): CAMERA_DISABLED then CAMERA_CONNECTED when i mod 6 = 3.
 *  - submission: manual when i mod 10 is 1–7 (70 %), automatic at the deadline otherwise (30 %).
 *  - late start (after the batch extension): i mod 10 = 0 (10 %), or the last learner when fewer
 *    than 10 run (so a 5-learner run still has one).
 */

export const MCQ_COUNT = 20;
export const SA_COUNT = 2;
export const OPTIONS_PER_MCQ = 4;
/** The correct option of MCQ q (0-based), as seeded. */
export const correctOption = (q) => q % OPTIONS_PER_MCQ;

export const mcqFinalOption = (i, q) => (7 * i + 3 * q) % OPTIONS_PER_MCQ;
/** The first answer of MCQ q before it is changed (q < 5 only), always different from the final one. */
export const mcqFirstOption = (i, q) => (mcqFinalOption(i, q) + 1) % OPTIONS_PER_MCQ;
export const CHANGED_MCQS = 5;
export const saText = (i, q) => `LOADTEST answer ${q + 1} from learner ${i}`;

/** Objective marks the plan earns (1 mark per MCQ, no negative marking). */
export function expectedObjectiveScore(i) {
  let s = 0;
  for (let q = 0; q < MCQ_COUNT; q++) if (mcqFinalOption(i, q) === correctOption(q)) s++;
  return s;
}

export const doesFocusViolation = (i) => i % 5 === 1;
export const doesClipboardViolation = (i) => i % 4 === 2;
export const doesCameraBlip = (i) => i % 6 === 3;
export const expectedCountedViolations = (i) => Number(doesFocusViolation(i)) + Number(doesClipboardViolation(i));

export const submitsManually = (i) => i % 10 >= 1 && i % 10 <= 7;

export function startsLate(i, users) {
  if (users >= 10) return i % 10 === 0;
  return users >= 5 && i === users;
}

/** Timelines (seconds after the assessment's start time). "quick" for 1–20 users, "full" for 50–200. */
export const PROFILES = {
  quick: {
    loginLeadS: 60,
    loginSpreadS: 30,
    startSpreadS: 30,
    answerGapS: 6,
    lateAnswerGapS: 4,
    evidenceMinS: 70,
    evidenceMaxS: 100,
    focusAtS: 60,
    clipboardAtS: 75,
    cameraBlipAtS: 80,
    notifyAtS: 90,
    extAtS: 150,
    lateStartS: 170,
    spikeAtS: 300,
    spikeSpreadS: 60,
    /** quick: no automatic submission (the deadline is 30+ min away) — the "auto" group submits manually here. */
    autoGroupSubmitAtS: 390,
    proctorDetailEveryS: 60,
    endS: 480,
  },
  full: {
    loginLeadS: 90,
    loginSpreadS: 60,
    startSpreadS: 45,
    answerGapS: 60,
    lateAnswerGapS: 15,
    evidenceMinS: 180,
    evidenceMaxS: 300,
    focusAtS: 360,
    clipboardAtS: 540,
    cameraBlipAtS: 660,
    notifyAtS: 600,
    extAtS: 1200,
    lateStartS: 1230,
    spikeAtS: 1980,
    spikeSpreadS: 60,
    autoGroupSubmitAtS: null,
    proctorDetailEveryS: 180,
    endS: 2880,
  },
};

export const EXTENSION_MINUTES = 10;
