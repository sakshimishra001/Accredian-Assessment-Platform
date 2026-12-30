import { describe, expect, it } from "vitest";
import * as plan from "../../loadtest/plan.mjs";
import { actionRefs, chunkPaths, encodeArgs, parseActionResult, propActionIds } from "../../loadtest/scripts/lib.mjs";
import { isLoadtestUser, learnerEmail, learnerName, loadtestUserWhere, LT_DOMAIN, proctorEmail, proctorName } from "../../scripts/loadtest/common";

/*
 * The load-test harness's own logic (no network, no database): the deterministic learner plan the
 * k6 run follows and verify checks, the Server Action wire format, action-id discovery, and the
 * LOADTEST marker that cleanup relies on.
 */

describe("learner plan", () => {
  const all = Array.from({ length: 100 }, (_, k) => k + 1);

  it("70 % submit manually, 30 % at the deadline", () => {
    expect(all.filter(plan.submitsManually)).toHaveLength(70);
  });

  it("10 % start after the batch extension at 100 users; a 5-user run still has one late starter; a 1-user run none", () => {
    expect(all.filter((i) => plan.startsLate(i, 100))).toHaveLength(10);
    expect([1, 2, 3, 4, 5].filter((i) => plan.startsLate(i, 5))).toEqual([5]);
    expect(plan.startsLate(1, 1)).toBe(false);
  });

  it("every changed answer ends on a different option than it started; scores vary across learners", () => {
    for (const i of all) for (let q = 0; q < plan.CHANGED_MCQS; q++) expect(plan.mcqFirstOption(i, q)).not.toBe(plan.mcqFinalOption(i, q));
    const scores = new Set(all.map(plan.expectedObjectiveScore));
    expect(scores.size).toBeGreaterThan(1);
    for (const s of scores) expect(s).toBeGreaterThanOrEqual(0);
    for (const s of scores) expect(s).toBeLessThanOrEqual(plan.MCQ_COUNT);
  });

  it("counted violations: focus and clipboard only; the camera blip never counts", () => {
    expect(plan.expectedCountedViolations(1)).toBe(1); // focus
    expect(plan.expectedCountedViolations(2)).toBe(1); // clipboard
    expect(plan.expectedCountedViolations(6)).toBe(2); // both
    expect(plan.expectedCountedViolations(3)).toBe(0); // camera blip only
    expect(all.filter(plan.doesCameraBlip).every((i) => plan.expectedCountedViolations(i) === Number(plan.doesFocusViolation(i)) + Number(plan.doesClipboardViolation(i)))).toBe(true);
  });

  it("both profiles: answers finish before the spike, the extension precedes late starts, late starters still fit in the window", () => {
    for (const p of [plan.PROFILES.quick, plan.PROFILES.full]) {
      expect(p.extAtS).toBeLessThan(p.lateStartS);
      expect(p.answerGapS * (plan.MCQ_COUNT + plan.SA_COUNT + plan.CHANGED_MCQS)).toBeLessThan(p.spikeAtS);
      expect(p.lateStartS + p.lateAnswerGapS * (plan.MCQ_COUNT + plan.SA_COUNT + plan.CHANGED_MCQS)).toBeLessThan(p.endS);
      expect(p.lateStartS).toBeLessThan(35 * 60); // the 35-minute window
      expect(p.evidenceMinS).toBeGreaterThanOrEqual(60); // the server's one-per-minute evidence limit
    }
    // Full: the manual spike comes after the extension and before the earliest extended deadline (≈ 40 min).
    expect(plan.PROFILES.full.spikeAtS).toBeGreaterThan(plan.PROFILES.full.extAtS);
    expect(plan.PROFILES.full.spikeAtS + plan.PROFILES.full.spikeSpreadS).toBeLessThan(40 * 60);
  });
});

describe("Server Action wire format", () => {
  it("arguments are a JSON array; strings starting with $ are escaped as React does", () => {
    expect(encodeArgs(["att-1", [{ assessmentQuestionId: "q1", selectedOptionIds: ["o1"], clientSeq: 2 }]])).toBe('["att-1",[{"assessmentQuestionId":"q1","selectedOptionIds":["o1"],"clientSeq":2}]]');
    expect(encodeArgs(["$weird", { reason: "$5 off" }])).toBe('["$$weird",{"reason":"$$5 off"}]');
  });

  it("the action's return value is read from the row the root row points at", () => {
    const body = '0:{"a":"$@1","f":"","b":"build-id"}\n1:{"ok":true,"data":{"attemptId":"cmabc"}}\n';
    expect(parseActionResult(body)).toEqual({ ok: true, data: { attemptId: "cmabc" } });
    expect(parseActionResult('0:{"a":"$@2"}\n2:{"ok":false,"error":"Time is up."}\n')).toEqual({ ok: false, error: "Time is up." });
    expect(parseActionResult("<html>404</html>")).toBeNull();
  });
});

describe("action-id discovery", () => {
  it("finds named references in client chunks and chunk paths in pages", () => {
    const js = 'x=(0,n.createServerReference)("605d3b6819f8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",n.callServer,void 0,n.findSourceMapURL,"saveResponsesAction")';
    expect(actionRefs(js)).toEqual({ saveResponsesAction: "605d3b6819f8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    const html = '<script src="/_next/static/chunks/abc123.js" async></script><script>self.__next_f.push([1,"I[1,[\\"static/chunks/def456.js\\"],\\"X\\"]"])</script>';
    expect(chunkPaths(html).sort()).toEqual(["/_next/static/chunks/abc123.js", "/_next/static/chunks/def456.js"]);
  });

  it("finds actions passed as props in the page's RSC payload (escaped or not)", () => {
    expect(propActionIds('self.__next_f.push([1,"5:{\\"id\\":\\"40aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\",\\"bound\\":null}"])')).toEqual(["40aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
    expect(propActionIds('{"id":"60bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","bound":null}')).toEqual(["60bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);
  });
});

describe("LOADTEST marker (cleanup's only criterion for users)", () => {
  it("matches the harness's accounts and nothing else", () => {
    expect(isLoadtestUser({ email: learnerEmail(1), name: learnerName(1) })).toBe(true);
    expect(isLoadtestUser({ email: proctorEmail(3), name: proctorName(3) })).toBe(true);
    // Either condition alone is not enough.
    expect(isLoadtestUser({ email: learnerEmail(1), name: "Real Person" })).toBe(false);
    expect(isLoadtestUser({ email: "someone@accredian.com", name: "LOADTEST Learner 001" })).toBe(false);
    expect(isLoadtestUser({ email: "loadtest@accredian.com", name: "Load Test" })).toBe(false);
    expect(loadtestUserWhere).toEqual({ email: { endsWith: `@${LT_DOMAIN}` }, name: { startsWith: "LOADTEST " } });
    expect(LT_DOMAIN).toBe("loadtest.invalid"); // a reserved TLD: never a real mailbox
  });
});
