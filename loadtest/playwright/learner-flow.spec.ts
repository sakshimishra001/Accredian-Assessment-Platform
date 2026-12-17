import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { mcqFinalOption, mcqFirstOption } from "../plan.mjs";

/*
 * The learner's real browser experience against the deployed platform (LOADTEST data only):
 * sign in → assessment page → camera + screen checks → start → answer (with an answer change) →
 * autosave → timer → presence → calculator → a counted violation (clipboard copy) and its alert →
 * refresh / reconnect (answers kept) → proctor notification (from a proctor browser) → submit → results.
 *
 *   BROWSERS=5 LOADTEST_BASE_URL=… LOADTEST_PASSWORD=… npx playwright test --config playwright.config.ts
 * Uses learners 1…BROWSERS of the current run (seed a fresh run first: one attempt per learner).
 */

const run = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", ".generated", "run.json"), "utf8"));
const PASSWORD = process.env.LOADTEST_PASSWORD ?? "";
const N = Math.min(Number(process.env.BROWSERS ?? 1), 20);
const FIRST = Number(process.env.FIRST_LEARNER ?? 1);
const EXAM = `/learner/assessment/${run.assessmentId}`;
const mcqs = run.questions.filter((q: { kind: string }) => q.kind === "MCQ");

async function waitForOpening(page: Page) {
  // The run's assessment opens a few minutes after seeding; wait for it (re-checking every 15 s).
  const opensAt = Date.parse(run.startAt);
  while (Date.now() < opensAt + 5_000) await page.waitForTimeout(Math.min(15_000, opensAt + 5_000 - Date.now()));
  await page.goto(EXAM);
}

/** A proctor browser sends a quick message to this learner's attempt. */
async function proctorSendsNotification(browser: Browser, learnerName: string) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator("#role").selectOption("reviewer");
  await page.getByLabel("Email").fill(run.proctors[0].email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(/\/proctor/);
  await page.goto(`/proctor/assessments/${run.assessmentId}`);
  await page.getByRole("link", { name: learnerName }).first().click();
  await page.getByRole("button", { name: "Please stay on the assessment screen." }).click();
  await page.getByRole("button", { name: /Send Notification/ }).click();
  await expect(page.getByText("Notification sent")).toBeVisible();
  await ctx.close();
}

for (let k = 0; k < N; k++) {
  const i = FIRST + k;
  const learner = run.learners[i - 1];
  const learnerName = `LOADTEST Learner ${String(i).padStart(3, "0")}`;

  test(`learner ${i}: full exam in a real browser`, async ({ page, browser }) => {
    const presence: number[] = [];
    page.on("response", (r) => {
      if (/\/api\/attempts\/[^/]+\/presence$/.test(r.url()) && r.request().method() === "POST") presence.push(r.status());
    });

    // Sign in.
    await page.goto("/learner/login");
    await page.getByLabel("Email").fill(learner.email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL(/\/learner/);

    // Assessment page: camera and screen checks, instructions, start.
    await waitForOpening(page);
    await page.getByRole("button", { name: /Allow camera access/ }).click();
    await expect(page.getByText(/Camera is ready/)).toBeVisible();
    await page.getByRole("button", { name: /^Share screen$/ }).click();
    await expect(page.locator('[data-screen-status="sharing"]')).toBeVisible();
    await page.getByLabel("I have read and understood the instructions.").check();
    await page.getByRole("button", { name: /Start assessment|Resume assessment/ }).click();

    // The exam: timer, answers (the first one changed), autosave.
    await expect(page.getByRole("timer")).toBeVisible();
    for (let q = 0; q < 3; q++) {
      const texts: string[] = mcqs[q].optionTexts;
      if (q === 0) await page.getByRole("button", { name: texts[mcqFirstOption(i, q)] }).click();
      await page.getByRole("button", { name: texts[mcqFinalOption(i, q)] }).click();
      await page.getByRole("button", { name: /Save & Next/ }).click();
    }
    await expect(page.locator('[data-save-state="saved"]')).toContainText("All answers saved", { timeout: 30_000 });

    // Calculator opens and closes without affecting the exam.
    await page.getByRole("button", { name: "Open calculator" }).click();
    await page.getByRole("button", { name: "Close calculator" }).click();

    // A counted violation: copying question text → the PROCTORING ALERT banner.
    await page.getByText(/\[LOADTEST\] Question/).first().selectText();
    await page.keyboard.press("Control+C");
    await expect(page.locator("[data-violation-alert]")).toContainText("Copy detected");
    await page.locator("[data-violation-alert]").getByRole("button", { name: "OK" }).click();

    // Refresh / reconnect: the saved answers come back from the server.
    await page.reload();
    await expect(page.getByRole("timer")).toBeVisible();
    await expect(page.locator('[data-save-state="saved"]')).toBeVisible();

    // A proctor message (every 5th learner, to keep the browser count down).
    if (k % 5 === 0) {
      await proctorSendsNotification(browser, learnerName);
      await expect(page.locator("[data-proctor-notifications]")).toContainText("Please stay on the assessment screen.", { timeout: 35_000 });
      await page.locator("[data-proctor-notifications]").getByRole("button", { name: "Got it" }).first().click();
    }

    // Presence heartbeats were accepted.
    await expect.poll(() => presence.filter((s) => s === 200).length, { timeout: 30_000 }).toBeGreaterThan(0);

    // Submit, then results.
    await page.getByRole("button", { name: /^Submit$/ }).click();
    await page.getByRole("button", { name: "Submit assessment" }).click();
    await expect(page.getByText(/submitted/i).first()).toBeVisible();
    await page.goto("/learner/results");
    await expect(page.getByText("Attempt #1")).toBeVisible();
  });
}
