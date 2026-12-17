import { beforeEach, describe, expect, it } from "vitest";
import { AnswerSync, SYNC, backoffMs, type ApiResult, type Clock, type Draft, type DraftStore, type PendingAnswer, type SaveData, type SaveState, type SubmitData, type Transport } from "@/lib/learner/answer-sync";

/*
 * P0 (internal test, 24 learners): some submissions took 10–15 minutes, some attempts were closed
 * automatically, and after a refresh some answers were gone. These tests drive the exam screen's
 * answer synchronisation against a fake server that follows the real server's rules (a lower
 * clientSeq is ignored; nothing is written once the attempt is closed; submit is idempotent), with a
 * fake clock and a network that can fail, hang, reorder or lose responses. No confirmed answer may
 * ever be lost, and "Saved" may only be shown after the server confirmed it.
 */

// ---------------------------------------------------------------------------
// Fake clock: timers run only when the test advances time.
// ---------------------------------------------------------------------------

class FakeClock implements Clock {
  t = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private next = 1;
  now = () => this.t;
  random = () => 0.5; // no jitter: backoff is exactly 2 s, 4 s, 8 s…
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (h: unknown) => void this.timers.delete(h as number);
  /** Advance time, running due timers in order and letting promises settle after each. */
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const due = [...this.timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = due[1].at;
      due[1].fn();
    }
    this.t = end;
    await settle();
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};

// ---------------------------------------------------------------------------
// Fake server: the attempt service's rules for one attempt.
// ---------------------------------------------------------------------------

type Behaviour = "ok" | "network" | "lose-response" | "hang" | "slow";

class FakeServer {
  answers = new Map<string, { draft: Draft; seq: number }>();
  status: "IN_PROGRESS" | "SUBMITTED" | "AUTO_SUBMITTED" | "TERMINATED" = "IN_PROGRESS";
  /** Behaviour of the next requests (first in, first out); "ok" when empty. */
  plan: Behaviour[] = [];
  requests: { kind: "save" | "submit"; answers: PendingAnswer[] }[] = [];
  inFlight = 0;
  maxInFlight = 0;
  submits = 0;
  /** Requests held by "slow": released by the test, applied at that moment (in any order). */
  held: (() => void)[] = [];

  apply(answers: PendingAnswer[]) {
    let saved = 0;
    for (const a of answers) {
      const stored = this.answers.get(a.assessmentQuestionId);
      if (stored && a.clientSeq <= stored.seq) continue; // older (out-of-order) save: ignored
      this.answers.set(a.assessmentQuestionId, { draft: { selected: a.selectedOptionIds, text: a.textAnswer, marked: a.markedForReview }, seq: a.clientSeq });
      saved++;
    }
    return saved;
  }

  private save(answers: PendingAnswer[]): ApiResult<SaveData> {
    if (this.status === "TERMINATED") return { ok: false, error: "Your assessment has been terminated. Your saved responses have been recorded.", status: 409 };
    if (this.status !== "IN_PROGRESS") return { ok: false, error: "This attempt has already been submitted. Answers can no longer be changed.", status: 409 };
    this.apply(answers);
    return { ok: true, data: { remainingSeconds: 600, savedAt: new Date(0).toISOString() } };
  }

  private submit(answers: PendingAnswer[]): ApiResult<SubmitData> {
    if (this.status === "TERMINATED") return { ok: false, error: "Your assessment has been terminated.", status: 409 };
    if (this.status !== "IN_PROGRESS") return { ok: true, data: { status: this.status, savedResponses: this.answers.size, alreadySubmitted: true, lateAnswersIgnored: false } };
    this.apply(answers);
    this.status = "SUBMITTED";
    this.submits++;
    return { ok: true, data: { status: "SUBMITTED", savedResponses: this.answers.size, alreadySubmitted: false, lateAnswersIgnored: false } };
  }

  transport(): Transport {
    const handle = <T,>(kind: "save" | "submit", answers: PendingAnswer[], signal: AbortSignal, run: () => ApiResult<T>): Promise<ApiResult<T>> => {
      this.requests.push({ kind, answers: structuredClone(answers) });
      const behaviour = this.plan.shift() ?? "ok";
      this.inFlight++;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      const done = () => this.inFlight--;
      if (behaviour === "network") {
        done();
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      if (behaviour === "lose-response") {
        run(); // the server did it…
        done();
        return Promise.reject(new TypeError("Failed to fetch")); // …but the browser never heard back
      }
      if (behaviour === "hang") {
        // The browser gives up (abort); the server never answers.
        signal.addEventListener("abort", done);
        return new Promise(() => {});
      }
      if (behaviour === "slow") {
        // Applied only when the test releases it — possibly after newer requests.
        return new Promise((resolve) => {
          this.held.push(() => {
            done();
            resolve(run());
          });
        });
      }
      done();
      return Promise.resolve(run());
    };
    return {
      save: (answers, signal) => handle("save", answers, signal, () => this.save(answers)),
      submit: (answers, signal) => handle("submit", answers, signal, () => this.submit(answers)),
    };
  }

  /** What the exam page loads on (re)open: the server's answers with their sequence numbers. */
  initial() {
    return [...this.answers].map(([id, a]) => ({ id, draft: a.draft, seq: a.seq }));
  }
}

class MemoryStore implements DraftStore {
  value: string | null = null;
  read = () => this.value;
  write = (v: string) => void (this.value = v);
  remove = () => void (this.value = null);
}

// ---------------------------------------------------------------------------

let clock: FakeClock;
let server: FakeServer;
let store: MemoryStore;
let states: SaveState[];
let refusals: string[];

function open(s = server, st: DraftStore | null = store, c = clock) {
  return new AnswerSync({
    transport: s.transport(),
    store: st,
    clock: c,
    onState: (x) => states.push(x),
    onRefused: (m) => refusals.push(m),
    initial: s.initial(),
    lastSavedAt: null,
  });
}

const pick = (option: string): Draft => ({ selected: [option], text: "", marked: false });
const write = (text: string): Draft => ({ selected: [], text, marked: false });
const serverValue = (id: string) => server.answers.get(id)?.draft;

beforeEach(() => {
  clock = new FakeClock();
  server = new FakeServer();
  store = new MemoryStore();
  states = [];
  refusals = [];
});

describe("1. autosave success", () => {
  it("saves 2 s after the last edit and shows Saved only after the server confirmed", async () => {
    const sync = open();
    sync.edit("q1", pick("a"));
    expect(states.at(-1)).toEqual({ kind: "pending" });
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS - 1);
    expect(server.requests).toHaveLength(0);
    await clock.advance(1);
    expect(server.requests).toHaveLength(1);
    expect(serverValue("q1")).toEqual(pick("a"));
    expect(states.at(-1)?.kind).toBe("saved");
    expect(sync.hasUnsaved()).toBe(false);
    expect(store.value).toBeNull(); // nothing left to recover
  });

  it("never reports Saved while the server hasn't confirmed (request in flight, failed or refused)", async () => {
    server.plan = ["slow"];
    const sync = open();
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    expect(states.map((s) => s.kind)).toEqual(["pending", "saving"]);
    expect(serverValue("q1")).toBeUndefined();
    server.held.shift()!();
    await settle();
    expect(states.at(-1)?.kind).toBe("saved");
    expect(sync.hasUnsaved()).toBe(false);
  });
});

describe("2. autosave failure and retry", () => {
  it("retries with exponential backoff and keeps the change until it is confirmed", async () => {
    server.plan = ["network", "network", "network"];
    const sync = open();
    sync.edit("q1", write("essay"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    expect(states.at(-1)).toEqual({ kind: "error", message: expect.stringMatching(/aren’t saved yet/) });
    expect(sync.hasUnsaved()).toBe(true);
    expect(JSON.parse(store.value!).answers.q1.draft.text).toBe("essay"); // kept in this browser meanwhile
    // 1st retry after 2 s, 2nd after 4 s more, 3rd (succeeds) after 8 s more.
    for (const [wait, expected] of [
      [1_999, 1],
      [1, 2],
      [3_999, 2],
      [1, 3],
      [7_999, 3],
      [1, 4],
    ] as const) {
      await clock.advance(wait);
      expect(server.requests).toHaveLength(expected);
    }
    expect(server.requests.map((r) => r.kind)).toEqual(["save", "save", "save", "save"]);
    expect(serverValue("q1")).toEqual(write("essay"));
    expect(states.at(-1)?.kind).toBe("saved");
    expect(store.value).toBeNull();
  });

  it("backoff grows 2 s → 4 s → 8 s → 16 s → 30 s cap, with ±20 % jitter", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n, () => 0.5))).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(backoffMs(1, () => 0)).toBe(1_600);
    expect(backoffMs(1, () => 1)).toBe(2_400);
  });

  it("a hung request is abandoned after its time limit and retried (it can't block saving forever)", async () => {
    server.plan = ["hang"];
    const sync = open();
    sync.edit("q1", pick("b"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS + SYNC.SAVE_TIMEOUT_MS);
    expect(states.at(-1)?.kind).toBe("error");
    await clock.advance(backoffMs(1, clock.random));
    expect(serverValue("q1")).toEqual(pick("b"));
    expect(sync.hasUnsaved()).toBe(false);
  });
});

describe("3. multiple rapid answer changes", () => {
  it("never has two saves in flight; edits made during a save go in the next one; the last value wins", async () => {
    server.plan = ["slow"];
    const sync = open();
    for (const o of ["a", "b", "c"]) sync.edit("q1", pick(o));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    expect(server.requests).toHaveLength(1);
    // While that save is in flight, the learner keeps answering and moves between questions.
    sync.edit("q1", pick("d"));
    sync.edit("q2", write("x"));
    void sync.flush();
    void sync.flush();
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS * 3);
    expect(server.requests).toHaveLength(1); // still waiting for the first
    server.held.shift()!();
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS * 3);
    expect(server.maxInFlight).toBe(1);
    expect(serverValue("q1")).toEqual(pick("d"));
    expect(serverValue("q2")).toEqual(write("x"));
    expect(sync.hasUnsaved()).toBe(false);
    expect(states.at(-1)?.kind).toBe("saved");
  });

  it("40 edits across 20 questions in quick succession: all end up saved with their final values", async () => {
    const sync = open();
    for (let i = 0; i < 40; i++) {
      sync.edit(`q${i % 20}`, pick(`o${i}`));
      await clock.advance(300);
    }
    await clock.advance(10_000);
    for (let q = 0; q < 20; q++) expect(serverValue(`q${q}`)).toEqual(pick(`o${q + 20}`));
    expect(server.requests.length).toBeLessThan(40);
  });
});

describe("4. out-of-order autosave responses", () => {
  it("a delayed older save that reaches the server after a newer one never overwrites it", async () => {
    server.plan = ["slow"];
    const sync = open();
    sync.edit("q1", pick("old"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    // The browser gives up on the slow request (time limit) and saves the newer answer.
    await clock.advance(SYNC.SAVE_TIMEOUT_MS);
    sync.edit("q1", pick("new"));
    await clock.advance(SYNC.RETRY_MAX_MS);
    expect(serverValue("q1")).toEqual(pick("new"));
    // The old request finally arrives at the server.
    server.held.shift()!();
    await settle();
    expect(serverValue("q1")).toEqual(pick("new"));
    expect(sync.hasUnsaved()).toBe(false);
  });
});

describe("5–6. refresh and recovery", () => {
  it("5. refresh after a confirmed save: the server's answers are shown, nothing to restore or resend", async () => {
    const sync = open();
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    sync.stop(false); // the page goes away
    const reopened = open();
    expect(reopened.recover()).toEqual([]);
    expect(reopened.draft("q1")).toEqual(pick("a"));
    await clock.advance(10_000);
    expect(server.requests).toHaveLength(1);
  });

  it("6. refresh while a save is pending: the unsaved answer is restored from this browser and saved", async () => {
    server.plan = ["hang"];
    const sync = open();
    sync.edit("q1", write("long answer"));
    sync.edit("q2", pick("c"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS); // request sent, no answer yet
    sync.stop(false); // refresh
    expect(server.answers.size).toBe(0);

    const reopened = open();
    const restored = reopened.recover();
    expect(restored.map((r) => r.id).sort()).toEqual(["q1", "q2"]);
    expect(reopened.draft("q1")).toEqual(write("long answer"));
    await clock.advance(1);
    expect(serverValue("q1")).toEqual(write("long answer"));
    expect(serverValue("q2")).toEqual(pick("c"));
    expect(store.value).toBeNull();
  });

  it("6b. refresh while the save actually reached the server: nothing is resent or duplicated", async () => {
    server.plan = ["lose-response"];
    const sync = open();
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    sync.stop(false);
    const reopened = open();
    expect(reopened.recover()).toEqual([]); // the server's copy is as new as the kept one
    expect(store.value).toBeNull();
  });

  it("an older copy kept in this browser never replaces a newer answer saved on the server (e.g. another device)", async () => {
    store.value = JSON.stringify({ v: 1, answers: { q1: { draft: pick("stale"), seq: 2 } } });
    server.answers.set("q1", { draft: pick("newer"), seq: 5 });
    const reopened = open();
    expect(reopened.recover()).toEqual([]);
    expect(reopened.draft("q1")).toEqual(pick("newer"));
  });

  it("a corrupt or unavailable browser store is ignored (the server copy still works)", async () => {
    store.value = "{not json";
    expect(open().recover()).toEqual([]);
    const throwing: DraftStore = {
      read: () => {
        throw new Error("SecurityError");
      },
      write: () => {
        throw new Error("QuotaExceeded");
      },
      remove: () => {
        throw new Error("SecurityError");
      },
    };
    const sync = open(server, throwing);
    expect(sync.recover()).toEqual([]);
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    expect(serverValue("q1")).toEqual(pick("a"));
  });
});

describe("7. submit while autosave is pending", () => {
  it("unsaved changes go with the submit (atomically) — nothing waits for the autosave timer", async () => {
    const sync = open();
    sync.edit("q1", pick("a"));
    sync.edit("q2", write("final"));
    const outcome = await sync.submit();
    expect(outcome).toMatchObject({ kind: "submitted", data: { status: "SUBMITTED", alreadySubmitted: false } });
    expect(server.requests.map((r) => r.kind)).toEqual(["submit"]);
    expect(server.requests[0].answers.map((a) => a.assessmentQuestionId).sort()).toEqual(["q1", "q2"]);
    expect(serverValue("q2")).toEqual(write("final"));
    expect(store.value).toBeNull();
    await clock.advance(60_000);
    expect(server.requests).toHaveLength(1); // no autosave after submitting
  });

  it("a save in flight finishes first (bounded by its time limit), then the submit carries the rest", async () => {
    server.plan = ["slow"];
    const sync = open();
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    sync.edit("q2", pick("b"));
    const submitted = sync.submit();
    await settle();
    expect(server.requests.map((r) => r.kind)).toEqual(["save"]);
    server.held.shift()!();
    const outcome = await submitted;
    expect(outcome.kind).toBe("submitted");
    expect(server.requests.map((r) => r.kind)).toEqual(["save", "submit"]);
    expect(serverValue("q1")).toEqual(pick("a"));
    expect(serverValue("q2")).toEqual(pick("b"));
  });

  it("a hung save delays the submit by at most the save time limit (not minutes)", async () => {
    server.plan = ["hang"];
    const sync = open();
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    const start = clock.t;
    const submitted = sync.submit();
    await clock.advance(SYNC.SAVE_TIMEOUT_MS);
    const outcome = await submitted;
    expect(outcome.kind).toBe("submitted");
    expect(clock.t - start).toBeLessThanOrEqual(SYNC.SAVE_TIMEOUT_MS);
    expect(serverValue("q1")).toEqual(pick("a"));
  });
});

describe("8–9. duplicate and simultaneous submissions", () => {
  it("8. submitting twice sends one request; both callers get the same outcome", async () => {
    const sync = open();
    sync.edit("q1", pick("a"));
    const [a, b] = await Promise.all([sync.submit(), sync.submit()]);
    expect(a).toBe(b);
    expect(server.requests.filter((r) => r.kind === "submit")).toHaveLength(1);
    expect(server.submits).toBe(1);
  });

  it("9. manual submit and the automatic submit at time-up at the same moment: one submission", async () => {
    const sync = open();
    sync.edit("q1", pick("a"));
    const manual = sync.submit();
    const auto = sync.submit();
    expect(await manual).toEqual(await auto);
    expect(server.submits).toBe(1);
    expect(server.status).toBe("SUBMITTED");
  });

  it("9b. two tabs of the same attempt submitting: the second gets the existing outcome (alreadySubmitted)", async () => {
    const tab1 = open();
    const tab2 = open(server, new MemoryStore());
    tab1.edit("q1", pick("a"));
    const [r1, r2] = await Promise.all([tab1.submit(), tab2.submit()]);
    expect(server.submits).toBe(1);
    expect([r1, r2].map((r) => r.kind === "submitted" && r.data.alreadySubmitted).sort()).toEqual([false, true]);
    expect(serverValue("q1")).toEqual(pick("a"));
  });
});

describe("10–11. network failure and lost responses during submission", () => {
  it("10. a network failure is retried; the submission and its answers get through", async () => {
    server.plan = ["network", "network"];
    const sync = open();
    sync.edit("q1", pick("a"));
    const submitted = sync.submit();
    await clock.advance(60_000);
    expect(await submitted).toMatchObject({ kind: "submitted", data: { alreadySubmitted: false } });
    expect(serverValue("q1")).toEqual(pick("a"));
    expect(server.submits).toBe(1);
  });

  it("10b. still no connection after every try: reported as failed, answers kept, and a later submit works", async () => {
    server.plan = Array(100).fill("network"); // the connection stays down
    const sync = open();
    sync.edit("q1", write("kept"));
    const submitted = sync.submit();
    await clock.advance(120_000);
    expect(await submitted).toMatchObject({ kind: "failed" });
    expect(server.status).toBe("IN_PROGRESS");
    expect(sync.hasUnsaved()).toBe(true);
    expect(JSON.parse(store.value!).answers.q1.draft.text).toBe("kept");
    // Connection back: autosave resumes on its own, and submitting again succeeds.
    server.plan = [];
    await clock.advance(SYNC.RETRY_MAX_MS);
    expect(serverValue("q1")).toEqual(write("kept"));
    expect(await sync.submit()).toMatchObject({ kind: "submitted" });
  });

  it("11. the server submitted but the response was lost: the retry returns the existing submission", async () => {
    server.plan = ["lose-response"];
    const sync = open();
    sync.edit("q1", pick("a"));
    const submitted = sync.submit();
    await clock.advance(10_000);
    const outcome = await submitted;
    expect(outcome).toMatchObject({ kind: "submitted", data: { status: "SUBMITTED", alreadySubmitted: true } });
    expect(server.submits).toBe(1);
    expect(serverValue("q1")).toEqual(pick("a"));
  });

  it("11b. a submit request that hangs is abandoned after its limit and retried (no endless 'Submitting…')", async () => {
    server.plan = ["hang"];
    const sync = open();
    sync.edit("q1", pick("a"));
    const submitted = sync.submit();
    await clock.advance(SYNC.SUBMIT_TIMEOUT_MS + backoffMs(1, clock.random));
    expect(await submitted).toMatchObject({ kind: "submitted" });
    expect(clock.t).toBeLessThan(60_000);
  });
});

describe("12. after a successful submission", () => {
  it("a refreshed page has nothing to restore; a late save from an old tab is refused, never written", async () => {
    const sync = open();
    sync.edit("q1", pick("a"));
    await sync.submit();
    const reopened = open();
    expect(reopened.recover()).toEqual([]);

    const oldTab = open(server, new MemoryStore());
    oldTab.edit("q1", pick("changed"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    expect(refusals.at(-1)).toMatch(/already been submitted/);
    expect(serverValue("q1")).toEqual(pick("a"));
  });

  it("server refusals (terminated / closed / paused) go to the screen and are not retried in a tight loop", async () => {
    server.status = "TERMINATED";
    const sync = open();
    sync.edit("q1", pick("a"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatch(/terminated/);
    sync.stop(true); // what the screen does
    await clock.advance(60_000);
    expect(server.requests).toHaveLength(1);
    expect(store.value).toBeNull();
  });

  it("paused: changes are kept and saved as soon as the assessment resumes", async () => {
    const sync = open();
    sync.pause();
    sync.edit("q1", pick("a"));
    await clock.advance(60_000);
    expect(server.requests).toHaveLength(0);
    sync.resume();
    await settle();
    expect(serverValue("q1")).toEqual(pick("a"));
  });
});

describe("13. many learners at once", () => {
  it.each([24, 50, 80, 100])("%i learners answering and submitting together over a flaky network: every answer is kept, each attempt submitted once", async (n) => {
    const servers = Array.from({ length: n }, () => new FakeServer());
    // A rough network: some saves and submits fail, are lost after reaching the server, or hang.
    const rough: Behaviour[] = ["ok", "network", "ok", "lose-response", "ok", "hang", "ok", "ok"];
    servers.forEach((s, i) => (s.plan = Array.from({ length: 12 }, (_, k) => rough[(i + k) % rough.length])));
    const syncs = servers.map((s) => open(s, new MemoryStore()));
    for (let round = 0; round < 10; round++) {
      syncs.forEach((sync, i) => sync.edit(`q${round}`, pick(`l${i}-r${round}`)));
      await clock.advance(1_500);
    }
    const outcomes = await Promise.all([...syncs.map((s) => s.submit()), clock.advance(10 * 60_000)]);
    for (let i = 0; i < n; i++) {
      expect(outcomes[i]).toMatchObject({ kind: "submitted" });
      expect(servers[i].submits).toBe(1);
      for (let round = 0; round < 10; round++) expect(servers[i].answers.get(`q${round}`)?.draft).toEqual(pick(`l${i}-r${round}`));
    }
  });
});

describe("deadline approaching (urgent mode)", () => {
  it("near the deadline every change is saved at once; entering urgent mode saves what is still unsaved", async () => {
    const sync = open();
    sync.edit("q1", pick("a")); // normally waits for the autosave delay…
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS - 1);
    expect(server.requests).toHaveLength(0);

    sync.setUrgent(true); // …but the countdown entered its last seconds: saved now
    await clock.advance(0);
    expect(server.requests).toHaveLength(1);
    expect(serverValue("q1")).toEqual(pick("a"));

    sync.edit("q2", write("last words")); // every further change goes at once
    await clock.advance(0);
    expect(server.requests).toHaveLength(2);
    expect(serverValue("q2")).toEqual(write("last words"));
    expect(sync.hasUnsaved()).toBe(false);

    sync.setUrgent(false); // e.g. extra time was granted: back to the normal delay
    sync.edit("q3", pick("c"));
    await clock.advance(SYNC.AUTOSAVE_DELAY_MS - 1);
    expect(server.requests).toHaveLength(2);
    await clock.advance(1);
    expect(server.requests).toHaveLength(3);
  });

  it("a failed save near the deadline is still retried with backoff (not hammered)", async () => {
    server.plan = ["network", "ok"];
    const sync = open();
    sync.setUrgent(true);
    sync.edit("q1", pick("a"));
    await clock.advance(0);
    expect(server.requests).toHaveLength(1); // failed
    await clock.advance(backoffMs(1, () => 0.5) - 1);
    expect(server.requests).toHaveLength(1); // waits for the backoff, even in urgent mode
    await clock.advance(1);
    expect(server.requests).toHaveLength(2);
    expect(serverValue("q1")).toEqual(pick("a"));
  });
});
