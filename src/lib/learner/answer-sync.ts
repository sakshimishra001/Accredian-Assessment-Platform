/*
 * The exam screen's answer synchronisation: autosave, retry, local recovery and submit. Plain
 * TypeScript (no React), so every timing case — retries, overlapping and out-of-order saves, refresh,
 * submit races, lost responses — is tested deterministically (tests/unit/answer-sync.test.ts).
 *
 * Guarantees:
 * - "Saved" is shown only after the server confirmed every change (never optimistically).
 * - One save request at a time; edits made meanwhile go in the next one. Each answer carries an
 *   increasing clientSeq, and the server ignores a lower one, so even a request that the browser gave
 *   up on but the server still applies late can never overwrite a newer answer.
 * - Every request has a time limit; a failed or timed-out save is retried with exponential backoff
 *   (with jitter) for as long as there are unsaved changes.
 * - Unsaved changes are also kept in this browser (per attempt) until the server confirms them, so a
 *   refresh, crash or lost connection doesn't lose them: on reload, any kept change newer than the
 *   server's copy is restored and saved.
 * - Submit is single-flight (a manual and an automatic submit share one request), waits for the save
 *   in progress, sends every unsaved change with it (saved atomically with the submission), and is
 *   retried after a network failure or timeout — safe because the server's submit is idempotent: if
 *   the first request went through but its response was lost, the retry returns the existing outcome.
 */

export interface Draft {
  selected: string[];
  text: string;
  marked: boolean;
}

export interface PendingAnswer {
  assessmentQuestionId: string;
  selectedOptionIds: string[];
  textAnswer: string;
  markedForReview: boolean;
  clientSeq: number;
}

/** A server reply: ok with data, refused with the server's message (HTTP 4xx), or a transport failure. */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

export interface SaveData {
  remainingSeconds: number;
  savedAt: string | Date;
}
export interface SubmitData {
  status: string;
  savedResponses: number;
  alreadySubmitted: boolean;
  lateAnswersIgnored: boolean;
}

export interface Transport {
  save(answers: PendingAnswer[], signal: AbortSignal): Promise<ApiResult<SaveData>>;
  submit(answers: PendingAnswer[], signal: AbortSignal): Promise<ApiResult<SubmitData>>;
}

/** Where unsaved changes are kept between page loads (localStorage in the browser). */
export interface DraftStore {
  read(): string | null;
  write(value: string): void;
  remove(): void;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  random(): number;
}

export type SaveState = { kind: "saved"; at: Date | null } | { kind: "saving" } | { kind: "pending" } | { kind: "error"; message: string };

export type SubmitOutcome =
  | { kind: "submitted"; data: SubmitData }
  /** The server refused (closed, locked, paused, missing file…): its message. Not retried. */
  | { kind: "refused"; error: string; status: number }
  /** No answer from the server after every retry: the learner can try again (nothing is lost). */
  | { kind: "failed"; error: string };

export const SYNC = {
  /** Changed answers are saved this long after the last edit (and at once when moving between questions). */
  AUTOSAVE_DELAY_MS: 2_000,
  /**
   * In the last this-many seconds before the deadline every change is saved at once (no autosave
   * delay): only answers that reach the server before the deadline count.
   */
  URGENT_SECONDS: 30,
  /** A save request that hasn't answered by then is abandoned and retried. */
  SAVE_TIMEOUT_MS: 20_000,
  /** Submitting may carry many answers and closes the attempt: a longer limit. */
  SUBMIT_TIMEOUT_MS: 45_000,
  /** Retry backoff: 2 s, 4 s, 8 s, 16 s, then every 30 s (each ±20 % jitter so learners don't retry in step). */
  RETRY_BASE_MS: 2_000,
  RETRY_MAX_MS: 30_000,
  /** Submit attempts before reporting failure to the learner (who can try again). */
  SUBMIT_TRIES: 4,
};

/** Refusals the screen reacts to itself (terminated, locked, closed, paused): passed on, never retried. */
export type RefusalHandler = (message: string, status: number) => void;

const NETWORK_ERROR = "No connection — your latest answers aren’t saved yet. Retrying…";
const TIMEOUT = 0; // pseudo status for a request the client gave up on

interface Stored {
  v: 1;
  answers: Record<string, { draft: Draft; seq: number }>;
}

export function backoffMs(failures: number, random: () => number): number {
  const base = Math.min(SYNC.RETRY_MAX_MS, SYNC.RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** A transport failure (timeout, no connection, server error): worth retrying. A 4xx is the server's answer. */
const retryable = (r: { ok: false; status: number }) => r.status === TIMEOUT || r.status >= 500 || r.status === 408 || r.status === 429;

export class AnswerSync {
  private drafts = new Map<string, Draft>();
  private seq = new Map<string, number>();
  private dirty = new Set<string>();
  private chain: Promise<boolean> = Promise.resolve(true);
  private timer: unknown = null;
  private failures = 0;
  private stopped = false;
  private paused = false;
  private urgent = false;
  private submitting: Promise<SubmitOutcome> | null = null;
  private state: SaveState;

  constructor(
    private readonly options: {
      transport: Transport;
      store: DraftStore | null;
      clock: Clock;
      onState: (state: SaveState) => void;
      onRefused: RefusalHandler;
      onTimeSync?: (remainingSeconds: number) => void;
      /** Server answers: id → saved values and the clientSeq the server holds. */
      initial: { id: string; draft: Draft; seq: number }[];
      lastSavedAt: Date | null;
    },
  ) {
    for (const a of options.initial) {
      this.drafts.set(a.id, a.draft);
      this.seq.set(a.id, a.seq);
    }
    this.state = { kind: "saved", at: options.lastSavedAt };
  }

  /**
   * Restore changes kept in this browser that the server doesn't have yet (newer clientSeq), mark them
   * unsaved and save them soon. Returns the restored answers so the screen can show them.
   */
  recover(): { id: string; draft: Draft }[] {
    const kept = this.readStore();
    if (!kept) return [];
    const restored: { id: string; draft: Draft }[] = [];
    for (const [id, { draft, seq }] of Object.entries(kept.answers)) {
      if (seq > (this.seq.get(id) ?? 0)) {
        this.drafts.set(id, draft);
        this.seq.set(id, seq);
        this.dirty.add(id);
        restored.push({ id, draft });
      }
    }
    this.persist();
    if (this.dirty.size) {
      this.setState({ kind: "pending" });
      this.schedule(0);
    }
    return restored;
  }

  draft(id: string): Draft | undefined {
    return this.drafts.get(id);
  }

  hasUnsaved(): boolean {
    return this.dirty.size > 0;
  }

  /** The learner changed an answer: unsaved until the server confirms it. */
  edit(id: string, draft: Draft) {
    if (this.stopped) return;
    this.drafts.set(id, draft);
    this.seq.set(id, (this.seq.get(id) ?? 0) + 1);
    this.dirty.add(id);
    this.persist();
    this.setState({ kind: "pending" });
    this.schedule(this.autosaveDelay);
  }

  /** The unsaved answers, in the shape the attempt service expects. */
  pending(): PendingAnswer[] {
    return [...this.dirty].map((id) => {
      const d = this.drafts.get(id) ?? { selected: [], text: "", marked: false };
      return { assessmentQuestionId: id, selectedOptionIds: d.selected, textAnswer: d.text, markedForReview: d.marked, clientSeq: this.seq.get(id) ?? 0 };
    });
  }

  /** Save every unsaved change now (after any save in progress). Resolves true once all sent changes are confirmed. */
  flush(): Promise<boolean> {
    this.clearTimer();
    this.chain = this.chain.then(() => this.saveOnce());
    return this.chain;
  }

  /**
   * The deadline is close (the screen calls this from its countdown): save every change at once
   * instead of after the autosave delay, so answers reach the server before time is up. Turning it on
   * with unsaved changes saves them now.
   */
  setUrgent(urgent: boolean) {
    if (this.urgent === urgent) return;
    this.urgent = urgent;
    if (urgent && this.dirty.size && !this.submitting) this.schedule(0);
  }

  private get autosaveDelay() {
    return this.urgent ? 0 : SYNC.AUTOSAVE_DELAY_MS;
  }

  /** Paused by the administrator: keep changes, stop saving until resumed. */
  pause() {
    this.paused = true;
    this.clearTimer();
    if (this.dirty.size) this.setState({ kind: "pending" });
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this.dirty.size) void this.flush();
  }

  /** The screen is unmounting: cancel the scheduled save (a remount — or the next edit — schedules again). */
  suspend() {
    this.clearTimer();
  }

  /**
   * The attempt is over (submitted, terminated, locked): stop saving. `forget` drops what this browser
   * kept — only once the server has the outcome (a submit confirmed, a termination / lock reported).
   */
  stop(forget: boolean) {
    this.stopped = true;
    this.clearTimer();
    if (forget) {
      this.dirty.clear();
      this.removeStore();
    }
  }

  /**
   * Submit (manual or automatic — one request either way). Waits for the save in progress (bounded by
   * its timeout), then submits every unsaved change with the attempt, retrying transport failures.
   */
  submit(): Promise<SubmitOutcome> {
    this.submitting ??= this.runSubmit().finally(() => {
      this.submitting = null;
      // Not submitted (refused or no connection): autosave carries on with whatever is unsaved.
      if (!this.stopped && this.dirty.size) this.schedule(this.autosaveDelay);
    });
    return this.submitting;
  }

  isSubmitting(): boolean {
    return this.submitting !== null;
  }

  // -------------------------------------------------------------------------

  private async runSubmit(): Promise<SubmitOutcome> {
    this.clearTimer();
    await this.chain; // the save in progress, if any (it has its own time limit)
    let last = "";
    for (let attempt = 1; attempt <= SYNC.SUBMIT_TRIES; attempt++) {
      const answers = this.pending();
      const r = await this.request((signal) => this.options.transport.submit(answers, signal), SYNC.SUBMIT_TIMEOUT_MS);
      if (r.ok) {
        this.stop(true);
        this.setState({ kind: "saved", at: new Date(this.options.clock.now()) });
        return { kind: "submitted", data: r.data };
      }
      if (!retryable(r)) return { kind: "refused", error: r.error, status: r.status };
      last = r.error;
      if (attempt < SYNC.SUBMIT_TRIES) await this.sleep(backoffMs(attempt, this.options.clock.random));
    }
    return { kind: "failed", error: last || "We couldn’t reach the server. Your answers are kept — please try submitting again." };
  }

  private async saveOnce(): Promise<boolean> {
    if (this.stopped || this.paused || this.submitting) return this.dirty.size === 0;
    const batch = this.pending();
    if (batch.length === 0) return true;
    this.setState({ kind: "saving" });
    const r = await this.request((signal) => this.options.transport.save(batch, signal), SYNC.SAVE_TIMEOUT_MS);
    if (this.stopped) return false;
    if (r.ok) {
      this.failures = 0;
      // Only what was sent and hasn't changed since is now saved.
      for (const a of batch) if (this.seq.get(a.assessmentQuestionId) === a.clientSeq) this.dirty.delete(a.assessmentQuestionId);
      this.persist();
      this.options.onTimeSync?.(r.data.remainingSeconds);
      if (this.dirty.size) {
        this.setState({ kind: "pending" });
        this.schedule(this.autosaveDelay);
      } else {
        this.setState({ kind: "saved", at: new Date(r.data.savedAt) });
      }
      return this.dirty.size === 0;
    }
    if (!retryable(r)) {
      // The server's answer (closed, terminated, locked, paused, invalid): the screen decides; changes stay kept.
      this.options.onRefused(r.error, r.status);
      if (!this.stopped && !this.paused) {
        this.setState({ kind: "error", message: r.error });
        this.failures++;
        this.schedule(backoffMs(this.failures, this.options.clock.random));
      }
      return false;
    }
    this.failures++;
    this.setState({ kind: "error", message: NETWORK_ERROR });
    this.schedule(backoffMs(this.failures, this.options.clock.random));
    return false;
  }

  /** Run a request with a time limit; a timeout or thrown network error becomes a retryable failure. */
  private async request<T>(send: (signal: AbortSignal) => Promise<ApiResult<T>>, timeoutMs: number): Promise<ApiResult<T>> {
    const controller = new AbortController();
    let timedOut = false;
    const handle = this.options.clock.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const timeout = new Promise<ApiResult<T>>((resolve) => controller.signal.addEventListener("abort", () => resolve({ ok: false, error: NETWORK_ERROR, status: TIMEOUT })));
      return await Promise.race([send(controller.signal), timeout]);
    } catch {
      return { ok: false, error: NETWORK_ERROR, status: TIMEOUT };
    } finally {
      if (!timedOut) this.options.clock.clearTimeout(handle);
    }
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => this.options.clock.setTimeout(resolve, ms));
  }

  private schedule(ms: number) {
    if (this.stopped || this.paused) return;
    this.clearTimer();
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, ms);
  }

  private clearTimer() {
    if (this.timer !== null) this.options.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private setState(state: SaveState) {
    this.state = state;
    this.options.onState(state);
  }

  /** Keep only the unsaved changes (with their sequence) in this browser. */
  private persist() {
    if (!this.options.store) return;
    if (this.dirty.size === 0) return this.removeStore();
    const answers: Stored["answers"] = {};
    for (const id of this.dirty) answers[id] = { draft: this.drafts.get(id)!, seq: this.seq.get(id) ?? 0 };
    try {
      this.options.store.write(JSON.stringify({ v: 1, answers } satisfies Stored));
    } catch {
      // Storage full or blocked (private window): the server copy and the in-memory state still work.
    }
  }

  private readStore(): Stored | null {
    try {
      const raw = this.options.store?.read();
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Stored;
      if (parsed?.v !== 1 || typeof parsed.answers !== "object" || !parsed.answers) return null;
      const valid: Stored["answers"] = {};
      for (const [id, a] of Object.entries(parsed.answers)) {
        const d = a?.draft;
        if (typeof a?.seq === "number" && d && Array.isArray(d.selected) && d.selected.every((x) => typeof x === "string") && typeof d.text === "string" && typeof d.marked === "boolean") {
          valid[id] = { draft: { selected: d.selected, text: d.text, marked: d.marked }, seq: a.seq };
        }
      }
      return { v: 1, answers: valid };
    } catch {
      return null;
    }
  }

  private removeStore() {
    try {
      this.options.store?.remove();
    } catch {
      // ignore
    }
  }
}

/** localStorage for one attempt's unsaved changes (null where storage is unavailable). */
export function browserDraftStore(attemptId: string): DraftStore | null {
  try {
    const storage = window.localStorage;
    const key = `exam-unsaved:${attemptId}`;
    return { read: () => storage.getItem(key), write: (v) => storage.setItem(key, v), remove: () => storage.removeItem(key) };
  } catch {
    return null;
  }
}

export const browserClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (h) => window.clearTimeout(h as number),
  random: () => Math.random(),
};

/** fetch → ApiResult: a 2xx is ok; a 4xx is the server's refusal (with its message); anything else is retryable. */
async function call<T>(url: string, init: RequestInit): Promise<ApiResult<T>> {
  const res = await fetch(url, { ...init, cache: "no-store", headers: { "Content-Type": "application/json" } });
  let body: { ok?: boolean; data?: T; error?: string } | null = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok && body?.ok) return { ok: true, data: body.data as T };
  return { ok: false, error: body?.error ?? "Something went wrong. Please try again.", status: res.status >= 400 ? res.status : 500 };
}

export function httpTransport(attemptId: string): Transport & { clock(signal: AbortSignal): Promise<ApiResult<unknown>> } {
  const base = `/api/attempts/${encodeURIComponent(attemptId)}`;
  return {
    save: (answers, signal) => call(`${base}/responses`, { method: "POST", body: JSON.stringify({ responses: answers }), signal }),
    submit: (answers, signal) => call(`${base}/submit`, { method: "POST", body: JSON.stringify({ responses: answers }), signal }),
    clock: (signal) => call(`${base}/clock`, { method: "POST", body: "{}", signal }),
  };
}
