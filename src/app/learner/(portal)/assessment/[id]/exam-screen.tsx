"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Ban, Bookmark, Calculator as CalculatorIcon, ChevronLeft, ChevronRight, Clock, CloudCheck, CloudOff, Eraser, Eye, Loader2, Lock, PauseCircle, Send } from "lucide-react";
import { cn } from "cn";
import { Calculator } from "@/components/exam/calculator";
import { Logo } from "@/components/proto/app-shell";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AnswerText } from "./answer-text";
import { attemptRuleText, sectionAnswerLimit, sectionLimitMessage, type SectionAttemptRule } from "@/lib/papers/rules";
import { QUESTION_TYPES, hasOptions } from "@/lib/questions/types";
import { formatTime } from "@/prototype/lib/format";
import { useToast } from "@/prototype/toast";
import { cameraLossType, createCameraMonitor, type CameraEventType } from "@/lib/proctoring/camera-monitor";
import { createClipboardMonitor, type ClipboardEventType } from "@/lib/proctoring/clipboard-monitor";
import { expectedInteractions } from "@/lib/proctoring/expected-interactions";
import { createFaceMonitor, type FaceReport, type FaceStatus } from "@/lib/proctoring/face-monitor";
import { LOCK_MESSAGE, TERMINATION_MESSAGE, type LockedBy, type TerminatedBy } from "@/lib/learner/staff-action";
import { createFocusMonitor } from "@/lib/proctoring/focus-monitor";
import { createDepartureTracker, createFullscreenMonitor, type FullscreenState } from "@/lib/proctoring/fullscreen-monitor";
import { recordProctoringEventAction, reportFocusLossAction } from "@/server/actions/attempts";
import { AnswerSync, browserClock, browserDraftStore, httpTransport, SYNC, type ApiResult, type Draft, type SaveState } from "@/lib/learner/answer-sync";
import type { AttemptView, ExamGroup, ExamQuestion } from "@/server/services/attempts";
import { AnswerFiles, QuestionMaterials, type AnswerFile } from "./answer-files";
import { CameraGate, cameraPermission, CameraPip, CameraWarningBanner, liveCameraStream, stopCamera, useCameraLease } from "./camera";
import { startFaceSampling } from "./face-detector";
import { usePresenceHeartbeat } from "./presence-heartbeat";
import { ProctorNotificationCard, useProctorNotifications } from "./proctor-notifications";
import { playTone, unlockAudio, unlockAudioOnFirstInteraction } from "@/lib/audio/alert-tones";
import { createSeen, learnerViolationNotice, type LearnerViolationNotice } from "@/lib/proctoring/sound-alerts";
import { captureFrame } from "./frame-capture";
import { liveScreenStream, openScreen, ScreenShareBanner, stopScreen, useScreenLease } from "./screen";
import { EVIDENCE_MAX_BYTES, SNAPSHOT_FORMAT, type EvidenceType } from "@/lib/proctoring/evidence";
import { uploadSnapshot } from "@/lib/proctoring/evidence-upload";
import type { FaceState, MonitoringStatus } from "@/lib/proctoring/monitoring-status";
import { createScreenMonitor, type ScreenEventType, type ScreenProblem, type ScreenShareStatus } from "@/lib/proctoring/screen-monitor";
import { createSnapshotScheduler } from "@/lib/proctoring/snapshot-schedule";
import { enterFullscreen, FULLSCREEN_DENIED, FULLSCREEN_UNSUPPORTED, FullscreenGate, isFullscreen, leaveFullscreen, useFullscreenSupported } from "./fullscreen";

/** How often the screen asks the server for the attempt's clock (pause / resume, time left). */
const CLOCK_POLL_MS = 15_000;
const CLOCK_POLL_PAUSED_MS = 5_000;
/** The server refuses changes while an administrator has paused the assessment. */
const PAUSED_ERROR = /paused/i;
/** The attempt was terminated (the server's message; never who or why — the clock says who). */
const TERMINATED_ERROR = /assessment has been terminated/i;
/** Focus monitoring locked the attempt (the server's message). */
const LOCKED_ERROR = /has been locked/i;
/** The attempt is already closed (submitted elsewhere, or time up). */
const CLOSED_ERROR = /already been submitted|Time is up/;
/** A clock request that hasn't answered by then is abandoned (the next poll tries again). */
const CLOCK_TIMEOUT_MS = 15_000;

type Clock = { status: string; paused: boolean; locked: boolean; lockedBy: LockedBy | null; terminatedBy: TerminatedBy | null; remainingSeconds: number };

interface Item {
  q: ExamQuestion;
  group?: ExamGroup;
  sectionId: string;
}

const EMPTY: Draft = { selected: [], text: "", marked: false };
const isAnswered = (q: ExamQuestion, d: Draft | undefined, files = 0) => files > 0 || (!!d && (hasOptions(q.type) ? d.selected.length > 0 : d.text.trim() !== ""));

/**
 * The exam: questions, navigation, autosave and the countdown. The attempt, the saved answers and
 * the deadline all come from the server; this screen only holds unsaved edits until they are saved.
 */
export function ExamScreen({ view }: { view: AttemptView }) {
  const router = useRouter();
  const toast = useToast();
  const { attempt, assessment, sections } = view;

  const items = useMemo<Item[]>(
    () =>
      sections.flatMap((s) =>
        s.items.flatMap((it): Item[] => (it.kind === "group" ? it.children.map((c) => ({ q: c, group: it, sectionId: s.id })) : [{ q: it, sectionId: s.id }])),
      ),
    [sections],
  );

  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(view.responses.map((r) => [r.assessmentQuestionId, { selected: r.selectedOptionIds, text: r.textAnswer ?? "", marked: r.markedForReview }])),
  );
  // Uploaded answer files per question (saved on the server as soon as they are uploaded).
  const [files, setFiles] = useState<Record<string, AnswerFile[]>>(() => Object.fromEntries(view.responses.map((r) => [r.assessmentQuestionId, r.attachments])));
  const fileCount = (id: string) => files[id]?.length ?? 0;
  /** A section's answered items (a case/passage is one item, answered when any of its parts is) — the unit of its answer limit. */
  const answeredItemsIn = (sectionId: string, draftOf: (id: string) => Draft | undefined = (id) => drafts[id]) =>
    new Set(
      items
        .filter((it) => it.sectionId === sectionId && isAnswered(it.q, draftOf(it.q.assessmentQuestionId), fileCount(it.q.assessmentQuestionId)))
        .map((it) => it.group?.id ?? it.q.assessmentQuestionId),
    );
  const closing = useRef(false);
  const [saveState, setSaveState] = useState<SaveState>({ kind: "saved", at: view.responses.length ? new Date(Math.max(...view.responses.map((r) => new Date(r.updatedAt).getTime()))) : null });
  // The server's refusal of a save (terminated, locked, closed, paused): handled by the latest render's functions.
  const refused = useRef<(message: string) => void>(() => {});
  // Autosave, retries, local recovery and submit (lib/learner/answer-sync.ts). Sequence numbers continue
  // from the server's, so a delayed save never overwrites a newer one.
  const [sync] = useState(
    () =>
      new AnswerSync({
        transport: httpTransport(attempt.id),
        store: typeof window === "undefined" ? null : browserDraftStore(attempt.id),
        clock: browserClock,
        onState: setSaveState,
        onRefused: (message) => refused.current(message),
        onTimeSync: (seconds) => {
          if (!pausedRef.current) deadline.current = Date.now() + seconds * 1000;
        },
        initial: view.responses.map((r) => ({ id: r.assessmentQuestionId, draft: { selected: r.selectedOptionIds, text: r.textAnswer ?? "", marked: r.markedForReview }, seq: r.clientSeq })),
        lastSavedAt: null,
      }),
  );
  const api = useMemo(() => httpTransport(attempt.id), [attempt.id]);

  const [index, setIndex] = useState(0);
  const [visited, setVisited] = useState<Set<string>>(() => new Set(items[0] ? [items[0].q.assessmentQuestionId] : []));
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Countdown: anchored to the server's remaining time and re-synced on every save and clock poll.
  // The server enforces the deadline; this is only the display. While the administrator has paused
  // the assessment the countdown stands still (deadline.current = null).
  const deadline = useRef<number | null>(null);
  const [remaining, setRemaining] = useState(attempt.remainingSeconds);
  const [paused, setPaused] = useState(attempt.paused);
  // Terminated / locked, and by whom (violation limit, proctor or administrator) for the learner's message.
  const [terminated, setTerminated] = useState<false | TerminatedBy>(false);
  const [locked, setLocked] = useState(attempt.locked);
  const [lockedBy, setLockedBy] = useState<LockedBy>(attempt.lockedBy ?? "staff");
  const lockedRef = useRef(attempt.locked);
  const [focusViolations, setFocusViolations] = useState(attempt.focusViolations);
  // Audio cues (phase 8 add-on): a short warning when a counted violation (focus, fullscreen, clipboard)
  // is recorded — once per violation number; never for camera / face / screen events. Cues only.
  const [violationSounds] = useState(createSeen);
  /** A newly counted violation: the warning sound and the on-screen alert, together, once per violation. */
  function alertViolation(eventType: Parameters<typeof learnerViolationNotice>[0], r: { recorded: boolean; outcome: string; violations: number; maxViolations: number }) {
    const notice = learnerViolationNotice(eventType, r, violationSounds);
    if (!notice) return;
    playTone("learner-violation");
    setViolationAlert(notice);
  }
  useEffect(() => {
    // Browsers allow sound only after an interaction: the click that started the exam, or the next one.
    void unlockAudio();
    return unlockAudioOnFirstInteraction();
  }, []);
  // The on-screen PROCTORING ALERT for the latest counted violation (non-blocking; dismissed by the learner).
  const [violationAlert, setViolationAlert] = useState<LearnerViolationNotice | null>(null);
  // Fullscreen enforcement: "in", "out" (required, e.g. after a reload or resume) or "exited" (just left).
  const [fullscreen, setFullscreen] = useState<FullscreenState>(() => (assessment.fullscreen && !isFullscreen() ? "out" : "in"));
  const fullscreenOk = useFullscreenSupported();
  const [fullscreenError, setFullscreenError] = useState<string | null>(null);
  /** One incident per departure, shared by focus monitoring, fullscreen and the camera (one exit → one violation). */
  const departures = useRef(createDepartureTracker(() => crypto.randomUUID())).current;
  // Camera required: the stream the pre-exam check opened (same page), or none after a reload — then
  // the learner passes the camera check again before the questions are shown. Never recorded or sent.
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(() => (assessment.camera ? liveCameraStream() : null));
  /** The camera just stopped during the exam (rather than being required again after a reload). */
  const [cameraLost, setCameraLost] = useState(false);
  /** The camera was lost because its permission was revoked (shown to the proctor as "Permission denied"). */
  const [cameraDenied, setCameraDenied] = useState(false);
  /** The learner opened the camera recovery check from the camera warning (closable; never forced). */
  const [cameraRecovery, setCameraRecovery] = useState(false);
  const cameraMonitor = useRef<ReturnType<typeof createCameraMonitor> | null>(null);
  useCameraLease(!!assessment.camera);
  // Face detection (with the camera): what the in-browser check currently sees, shown under the preview.
  const faceDetection = assessment.camera?.faceDetection ?? null;
  const [faceStatus, setFaceStatus] = useState<FaceStatus | null>(faceDetection ? "starting" : null);
  const faceMonitor = useRef<ReturnType<typeof createFaceMonitor> | null>(null);
  // Learner tool: opening or closing it doesn't touch answers, autosave, the timer or navigation.
  const [calculatorOpen, setCalculatorOpen] = useState(false);
  const pausedRef = useRef(attempt.paused);
  useEffect(() => {
    deadline.current = attempt.paused ? null : Date.now() + attempt.remainingSeconds * 1000;
    const t = setInterval(() => {
      if (deadline.current !== null) setRemaining(Math.max(0, Math.round((deadline.current - Date.now()) / 1000)));
    }, 1000);
    return () => clearInterval(t);
  }, [attempt.remainingSeconds, attempt.paused]);

  /** Who did it, from the server's clock — when the screen only learnt *that* it happened (a refused save). */
  function resolveWho(apply: (clock: { lockedBy: LockedBy | null; terminatedBy: TerminatedBy | null }) => void) {
    fetchClock()
      .then((r) => r.ok && apply(r.data))
      .catch(() => {});
  }

  /** The attempt's clock from the server (a route handler, so it never waits behind other requests), with a time limit. */
  async function fetchClock(): Promise<ApiResult<Clock>> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), CLOCK_TIMEOUT_MS);
    try {
      return (await api.clock(controller.signal)) as ApiResult<Clock>;
    } finally {
      clearTimeout(t);
    }
  }

  /** The attempt was terminated (violation limit, proctor or administrator): stop everything. */
  function enterTerminated(by?: TerminatedBy | null) {
    if (!by) resolveWho((c) => c.terminatedBy && setTerminated(c.terminatedBy));
    closing.current = true;
    deadline.current = null;
    sync.stop(true);
    setConfirmSubmit(false);
    setViolationAlert(null);
    // Who is filled in when known (the clock is asked otherwise); until then a neutral message.
    setTerminated((current) => by ?? (current || "staff"));
    leaveFullscreen();
    stopCamera();
    stopScreen();
  }

  /** The attempt was locked (violation limit, proctor or administrator): nothing more can be changed or submitted (the timer runs on). */
  function enterLocked(by?: LockedBy | null) {
    if (by) setLockedBy(by);
    else resolveWho((c) => c.lockedBy && setLockedBy(c.lockedBy));
    lockedRef.current = true;
    sync.stop(true);
    setConfirmSubmit(false);
    setViolationAlert(null);
    setLocked(true);
    leaveFullscreen();
    stopCamera();
    stopScreen();
  }

  /** Freeze the countdown at the server's remaining time (the assessment was paused). */
  function enterPause(remainingSeconds?: number) {
    pausedRef.current = true;
    deadline.current = null;
    sync.pause();
    if (remainingSeconds !== undefined) setRemaining(remainingSeconds);
    setPaused(true);
  }

  /** The attempt was closed on the server (submitted elsewhere or time up): show the outcome. */
  function closed(message: string) {
    if (closing.current) return;
    closing.current = true;
    sync.stop(true);
    stopCamera();
    stopScreen();
    toast.info("Your attempt is closed", message);
    router.refresh();
  }

  /** A save the server refused: the attempt ended, was locked or paused (other refusals stay unsaved and are retried). */
  refused.current = (message: string) => {
    if (TERMINATED_ERROR.test(message)) enterTerminated();
    else if (LOCKED_ERROR.test(message)) enterLocked();
    else if (CLOSED_ERROR.test(message)) closed(message);
    else if (PAUSED_ERROR.test(message)) enterPause();
  };

  // Answers changed in this browser but not yet confirmed by the server before a refresh, crash or
  // lost connection: restored on screen and saved now (only those newer than the server's copy).
  useEffect(() => {
    // Read from browser storage once mounted (the server render can't see it).
    const t = setTimeout(() => {
      const restored = sync.recover();
      if (!restored.length) return;
      setDrafts((prev) => ({ ...prev, ...Object.fromEntries(restored.map((r) => [r.id, r.draft])) }));
      toast.info("Unsaved answers restored", `${restored.length} answer${restored.length === 1 ? "" : "s"} from before the page reloaded ${restored.length === 1 ? "is" : "are"} being saved now.`);
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per attempt
  }, [sync]);

  // The attempt's clock from the server: picks up a pause or resume by the administrator (and a
  // closed attempt) without a reload, and keeps the countdown aligned with the server.
  useEffect(() => {
    let stopped = false;
    let t: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await fetchClock();
        if (stopped || closing.current) return;
        if (result.ok) {
          const clock = result.data;
          if (clock.status === "TERMINATED") return enterTerminated(clock.terminatedBy);
          if (clock.locked && !lockedRef.current) enterLocked(clock.lockedBy);
          if (clock.status !== "IN_PROGRESS") return closed("Your attempt has been submitted.");
          if (clock.paused) enterPause(clock.remainingSeconds);
          else {
            pausedRef.current = false;
            deadline.current = Date.now() + clock.remainingSeconds * 1000;
            setRemaining(clock.remainingSeconds);
            setPaused(false);
            sync.resume();
          }
        }
      } catch {
        // Offline for a moment: the next poll (or save) catches up.
      }
      if (!stopped) t = setTimeout(poll, pausedRef.current ? CLOCK_POLL_PAUSED_MS : CLOCK_POLL_MS);
    }
    t = setTimeout(poll, pausedRef.current ? CLOCK_POLL_PAUSED_MS : CLOCK_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one poller per attempt
  }, [attempt.id]);

  useEffect(() => () => sync.suspend(), [sync]);

  // Warn before leaving the page with unsaved answers.
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (sync.hasUnsaved()) e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [sync]);

  const edit = (id: string, patch: Partial<Draft>) => {
    const next = { ...(sync.draft(id) ?? EMPTY), ...patch };
    // "Attempt any / up to / exactly N": answering another item beyond N is refused here, as the
    // server would refuse the save. Changing or clearing an answer is always allowed.
    const it = items.find((x) => x.q.assessmentQuestionId === id);
    if (it && !isAnswered(it.q, sync.draft(id), fileCount(id)) && isAnswered(it.q, next, fileCount(id))) {
      const sec = sections.find((s) => s.id === it.sectionId);
      const limit = sec ? sectionAnswerLimit(sec.attemptRule, sec.attemptCount) : null;
      if (sec && limit != null) {
        const answered = answeredItemsIn(sec.id, (qid) => sync.draft(qid));
        if (!answered.has(it.group?.id ?? id) && answered.size >= limit) {
          toast.error("Section limit reached", sectionLimitMessage(sec.title, limit));
          return;
        }
      }
    }
    setDrafts((prev) => ({ ...prev, [id]: next }));
    sync.edit(id, next);
  };

  const goTo = (i: number) => {
    if (i < 0 || i >= items.length) return;
    setIndex(i);
    setVisited((v) => new Set(v).add(items[i].q.assessmentQuestionId));
    if (sync.hasUnsaved()) void sync.flush();
  };

  /**
   * Submit — by the learner or automatically when the countdown ends; both share one request. Every
   * unsaved change goes with it; a lost response or a dropped connection is retried, and a retry of a
   * submit that already went through returns its outcome (the server's submit is idempotent).
   */
  async function submit(auto = false) {
    if (closing.current) return;
    setSubmitting(true);
    const outcome = await sync.submit();
    if (closing.current) return; // the other caller (manual / automatic) already handled it
    if (outcome.kind === "submitted") {
      closing.current = true;
      setConfirmSubmit(false);
      leaveFullscreen();
      stopCamera();
      stopScreen();
      const r = outcome.data;
      if (r.lateAnswersIgnored) toast.info("Time is up", "Your answers saved before the deadline were submitted. Changes made after time ran out couldn’t be saved.");
      else if (r.status === "AUTO_SUBMITTED" || auto) toast.info("Time is up", "Your saved answers were submitted automatically.");
      else toast.success(r.alreadySubmitted ? "Assessment already submitted" : "Assessment submitted", `${r.savedResponses} answers saved.`);
      router.refresh();
      return;
    }
    setSubmitting(false);
    if (outcome.kind === "refused") {
      if (TERMINATED_ERROR.test(outcome.error)) return enterTerminated();
      if (LOCKED_ERROR.test(outcome.error)) return enterLocked();
      if (CLOSED_ERROR.test(outcome.error)) return closed(outcome.error);
      if (PAUSED_ERROR.test(outcome.error)) {
        setConfirmSubmit(false);
        return enterPause();
      }
      toast.error("Couldn’t submit", outcome.error);
      return;
    }
    // No answer from the server after several tries: did it go through? The clock knows.
    const clock = await fetchClock().catch(() => null);
    if (clock?.ok && clock.data.status !== "IN_PROGRESS") {
      if (clock.data.status === "TERMINATED") return enterTerminated(clock.data.terminatedBy);
      return closed("Your attempt has been submitted.");
    }
    toast.error("Couldn’t submit", "We couldn’t reach the server. Your answers are kept on this device — check your connection and submit again.");
  }

  // Focus monitoring: the browser only reports that the learner left the exam (one incident per
  // departure — a hidden tab and a lost window focus from the same departure count once); the
  // server keeps the count and applies the limit. Nothing is reported while paused, locked or closed,
  // nor for the exam's own frames and announced native dialogs (file picker, downloads, camera
  // prompt) — see lib/proctoring/focus-monitor.ts.
  useEffect(() => {
    if (!assessment.focusMonitoring) return;

    async function report(incidentId: string) {
      try {
        const result = await reportFocusLossAction(attempt.id, incidentId);
        if (!result.ok) {
          if (TERMINATED_ERROR.test(result.error)) enterTerminated();
          else if (/already been submitted|Time is up/.test(result.error)) closed(result.error);
          return;
        }
        const r = result.data!;
        alertViolation("FOCUS_LOST", r);
        setFocusViolations(r.violations);
        if (r.outcome === "TERMINATED") enterTerminated("violation_limit");
        else if (r.outcome === "LOCKED") enterLocked("violation_limit");
      } catch {
        // Offline: the incident isn't counted (browser-based monitoring has limits).
      }
    }
    const monitor = createFocusMonitor({
      isIdle: () => closing.current || pausedRef.current || lockedRef.current,
      hasFocus: () => document.hasFocus(),
      focusInFrame: () => document.activeElement?.tagName === "IFRAME",
      isVisible: () => document.visibilityState === "visible",
      expected: expectedInteractions,
      onLeave: () => void report(departures.leave("focus")),
      onBack: () => departures.back("focus"),
    });
    const onVisibility = () => monitor.visibilityChange();
    const onBlur = () => monitor.blur();
    const onFocus = () => monitor.focus();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      monitor.dispose();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one monitor per attempt
  }, [attempt.id, assessment.focusMonitoring]);

  // Fullscreen enforcement: the browser says whether the exam is in fullscreen; an exit is reported
  // once (however many events the browser fires for it) and the server decides whether it counts.
  // Nothing is reported while paused, locked or closing — after a resume the learner is just asked
  // to return. Exits share the departure with focus monitoring, so one Alt+Tab counts once.
  useEffect(() => {
    if (!assessment.fullscreen) return;
    async function report(incidentId: string) {
      try {
        const result = await recordProctoringEventAction(attempt.id, { eventType: "FULLSCREEN_EXIT", incidentId });
        if (!result.ok) {
          if (TERMINATED_ERROR.test(result.error)) enterTerminated();
          else if (LOCKED_ERROR.test(result.error)) enterLocked();
          else if (/already been submitted|Time is up/.test(result.error)) closed(result.error);
          return;
        }
        const r = result.data!;
        alertViolation("FULLSCREEN_EXIT", r);
        setFocusViolations(r.violations);
        if (r.outcome === "TERMINATED") enterTerminated("violation_limit");
        else if (r.outcome === "LOCKED") enterLocked("violation_limit");
      } catch {
        // Offline: the exit isn't counted (browser-based monitoring has limits); the gate still shows.
      }
    }
    const monitor = createFullscreenMonitor({
      isFullscreen,
      isIdle: () => closing.current || pausedRef.current || lockedRef.current,
      // Browsers may leave fullscreen to show a native dialog the exam opened (e.g. the file picker).
      isExpected: () => expectedInteractions.covers("fullscreen"),
      onExit: () => void report(departures.leave("fullscreen")),
    });
    const onChange = () => {
      const state = monitor.sync();
      if (state === "in") {
        departures.back("fullscreen");
        setFullscreenError(null);
      }
      setFullscreen(state);
    };
    onChange();
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one monitor per attempt
  }, [attempt.id, assessment.fullscreen]);

  // Clipboard monitoring: copy / cut / paste in the exam are reported — only that they happened, never
  // what was copied or pasted (clipboard data is not read) — and are not blocked, so typing and
  // answering work as normal. Each operation is its own event; independent of focus and fullscreen.
  // Nothing is reported while paused, locked or closing.
  useEffect(() => {
    if (!assessment.clipboardMonitoring) return;
    async function report(eventType: ClipboardEventType) {
      try {
        const result = await recordProctoringEventAction(attempt.id, { eventType, incidentId: crypto.randomUUID() });
        if (!result.ok) {
          if (TERMINATED_ERROR.test(result.error)) enterTerminated();
          else if (LOCKED_ERROR.test(result.error)) enterLocked();
          else if (/already been submitted|Time is up/.test(result.error)) closed(result.error);
          return;
        }
        const r = result.data!;
        alertViolation(eventType, r);
        setFocusViolations(r.violations);
        if (r.outcome === "TERMINATED") enterTerminated("violation_limit");
        else if (r.outcome === "LOCKED") enterLocked("violation_limit");
      } catch {
        // Offline: the operation isn't counted (browser-based monitoring has limits).
      }
    }
    const monitor = createClipboardMonitor({ isIdle: () => closing.current || pausedRef.current || lockedRef.current, report: (t) => void report(t) });
    const handlers = { copy: (e: Event) => monitor.handle("copy", e), cut: (e: Event) => monitor.handle("cut", e), paste: (e: Event) => monitor.handle("paste", e) };
    for (const [kind, handler] of Object.entries(handlers)) document.addEventListener(kind, handler, true);
    return () => {
      for (const [kind, handler] of Object.entries(handlers)) document.removeEventListener(kind, handler, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one monitor per attempt
  }, [attempt.id, assessment.clipboardMonitoring]);

  // Camera (proctoring with "Require camera"): the browser says when the camera stops — the track
  // ends (unplugged, turned off, taken by the system) or the permission is revoked. A loss is reported
  // once and the server decides whether it counts; the questions stay hidden until the learner passes
  // the camera check again. Nothing is reported while paused, locked or closing. Losses share the
  // departure with focus and fullscreen, so leaving fullscreen to re-allow the camera counts once.
  async function reportCamera(eventType: CameraEventType, incidentId: string) {
    try {
      const result = await recordProctoringEventAction(attempt.id, { eventType, incidentId });
      if (!result.ok) {
        if (TERMINATED_ERROR.test(result.error)) enterTerminated();
        else if (LOCKED_ERROR.test(result.error)) enterLocked();
        else if (/already been submitted|Time is up/.test(result.error)) closed(result.error);
        return;
      }
      const r = result.data!;
      setFocusViolations(r.violations);
      if (r.outcome === "TERMINATED") enterTerminated("violation_limit");
      else if (r.outcome === "LOCKED") enterLocked("violation_limit");
    } catch {
      // Offline: the loss isn't counted (browser-based monitoring has limits); the gate still shows.
    }
  }

  useEffect(() => {
    if (!assessment.camera || !cameraStream) return;
    const monitor = (cameraMonitor.current ??= createCameraMonitor({
      isIdle: () => closing.current || pausedRef.current || lockedRef.current,
      onLoss: (type) => void reportCamera(type, departures.leave("camera")),
    }));
    monitor.ready();
    departures.back("camera");
    // The camera is (back) on: a timeline notice for the proctor (recorded, never counted).
    if (!evidenceIdle()) reportNotice("CAMERA_CONNECTED");
    let done = false;
    let endedTimer: ReturnType<typeof setTimeout> | null = null;
    let permission: PermissionStatus | null = null;
    function lose(type: CameraEventType) {
      if (done) return;
      done = true;
      stopCamera();
      setCameraLost(true);
      setCameraDenied(type === "CAMERA_PERMISSION_REVOKED");
      setCameraStream(null);
      monitor.lost(type);
    }
    // A revoked permission also ends the track: give the permission change a moment to arrive first.
    const onEnded = () => {
      endedTimer ??= setTimeout(async () => lose(cameraLossType(await cameraPermission())), 300);
    };
    const tracks = cameraStream.getVideoTracks();
    for (const t of tracks) t.addEventListener("ended", onEnded);
    if (!tracks.some((t) => t.readyState === "live")) onEnded();
    navigator.permissions
      ?.query({ name: "camera" as PermissionName })
      .then((status) => {
        if (done) return;
        permission = status;
        status.onchange = () => {
          if (status.state !== "granted") lose("CAMERA_PERMISSION_REVOKED");
        };
      })
      .catch(() => {});
    return () => {
      done = true;
      if (endedTimer) clearTimeout(endedTimer);
      for (const t of tracks) t.removeEventListener("ended", onEnded);
      if (permission) permission.onchange = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one watcher per camera stream
  }, [attempt.id, assessment.camera, cameraStream]);

  // Face detection: runs in this browser on the existing camera stream (no second stream, nothing
  // sent but the event itself). A sustained missing face or a second person is reported once per
  // episode; the server decides whether it counts and applies the action. Silent while paused,
  // locked or closing, while the page is hidden and while the camera gate is up (no stream). A
  // detector failure only shows "Face check unavailable" — never a violation; camera-loss monitoring
  // is unaffected. A missing face shares the departure with focus / fullscreen / camera.
  async function reportFace(r: FaceReport) {
    try {
      const result = await recordProctoringEventAction(attempt.id, { eventType: r.eventType, incidentId: r.incidentId, durationMs: Math.round(r.durationMs), metadata: { faces: r.faces } });
      if (!result.ok) {
        if (TERMINATED_ERROR.test(result.error)) enterTerminated();
        else if (LOCKED_ERROR.test(result.error)) enterLocked();
        else if (/already been submitted|Time is up/.test(result.error)) closed(result.error);
        return;
      }
      const o = result.data!;
      setFocusViolations(o.violations);
      if (o.outcome === "TERMINATED") enterTerminated("violation_limit");
      else if (o.outcome === "LOCKED") enterLocked("violation_limit");
      else if (o.recorded) {
        toast.info(
          "Proctoring violation recorded",
          `${r.eventType === "FACE_NOT_DETECTED" ? "Your face wasn’t visible to the camera for a while." : "More than one person was visible to the camera."} Violation ${o.violations} of ${o.maxViolations}.`,
        );
      }
    } catch {
      // Offline: the episode isn't counted (browser-based monitoring has limits).
    }
  }

  useEffect(() => {
    if (!faceDetection || !cameraStream) return;
    const idle = () => closing.current || pausedRef.current || lockedRef.current;
    const monitor = (faceMonitor.current ??= createFaceMonitor({
      isIdle: idle,
      events: faceDetection,
      departures,
      newId: () => crypto.randomUUID(),
      report: (r) => void reportFace(r),
    }));
    const stop = startFaceSampling(cameraStream, {
      shouldSample: () => document.visibilityState === "visible" && !idle(),
      onIdle: () => setFaceStatus(monitor.reset()),
      onSample: (now, sample) => setFaceStatus(monitor.sample(now, sample)),
      onUnavailable: () => setFaceStatus(monitor.unavailable()),
    });
    return () => {
      stop();
      setFaceStatus(monitor.reset());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one detector loop per camera stream
  }, [attempt.id, faceDetection?.missing, faceDetection?.multiple, cameraStream]);

  // Proctoring evidence (phase 7). Screen sharing: the learner shares their entire screen (the
  // browser's own picker); if it stops, a non-blocking banner asks them to share again and a notice
  // is recorded for the proctor — never a violation, never a lock or termination. Snapshots: a still
  // frame of the camera / the shared screen at randomized times (independent schedules), uploaded
  // and dropped at once. Live status (camera / face / screen) goes to the proctor with the presence
  // heartbeat. None of it can block autosave, navigation, the timer or submission: every failure is
  // ignored (an upload is retried once).
  const [screenStream, setScreenStream] = useState<MediaStream | null>(() => (assessment.screen ? liveScreenStream() : null));
  const [screenStatus, setScreenStatus] = useState<ScreenShareStatus>(() => (assessment.screen && liveScreenStream() ? "sharing" : "not-requested"));
  const [screenError, setScreenError] = useState<ScreenProblem | null>(null);
  useScreenLease(!!assessment.screen);
  const screenMonitor = useRef<ReturnType<typeof createScreenMonitor> | null>(null);
  const cameraStreamRef = useRef(cameraStream);
  const screenStreamRef = useRef(screenStream);
  useEffect(() => {
    cameraStreamRef.current = cameraStream;
    screenStreamRef.current = screenStream;
  });

  /** Paused, locked or closing: no snapshots and no notices. */
  function evidenceIdle() {
    return closing.current || pausedRef.current || lockedRef.current;
  }
  /** A camera / screen notice for the proctor's timeline (recorded, never counted). Best-effort. */
  function reportNotice(eventType: "CAMERA_CONNECTED" | ScreenEventType) {
    recordProctoringEventAction(attempt.id, { eventType }).catch(() => {});
  }
  function screenMon() {
    return (screenMonitor.current ??= createScreenMonitor({ isIdle: evidenceIdle, report: reportNotice }));
  }

  async function shareScreen() {
    const before = screenStatus;
    setScreenError(null);
    setScreenStatus("requesting");
    const r = await openScreen();
    if (r.ok) {
      setScreenStatus("sharing");
      setScreenStream(r.stream);
      return;
    }
    setScreenError(r.problem);
    if (r.problem === "denied") {
      screenMon().denied();
      setScreenStatus("denied");
    } else setScreenStatus(before === "not-requested" || before === "requesting" ? "stopped" : before);
  }

  useEffect(() => {
    if (!assessment.screen || !screenStream) return;
    const monitor = screenMon();
    monitor.started();
    const tracks = screenStream.getVideoTracks();
    let ended = false;
    const onEnded = () => {
      if (ended) return;
      ended = true;
      stopScreen();
      setScreenStream(null);
      setScreenStatus("stopped");
      monitor.stopped();
    };
    for (const t of tracks) t.addEventListener("ended", onEnded);
    const check = tracks.some((t) => t.readyState === "live") ? null : setTimeout(onEnded, 0);
    return () => {
      ended = true;
      if (check) clearTimeout(check);
      for (const t of tracks) t.removeEventListener("ended", onEnded);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one watcher per shared stream
  }, [attempt.id, assessment.screen, screenStream]);

  async function captureAndUpload(type: EvidenceType, stream: MediaStream | null) {
    if (!stream) return;
    const image = await captureFrame(stream, SNAPSHOT_FORMAT[type]);
    if (!image || image.size > EVIDENCE_MAX_BYTES || evidenceIdle()) return;
    await uploadSnapshot(attempt.id, type, image, { stopped: evidenceIdle });
  }

  // Camera snapshots: scheduled once the camera is on (after a reload too — never straight away).
  useEffect(() => {
    if (!assessment.camera?.snapshots || !cameraStream) return;
    const scheduler = createSnapshotScheduler({ canCapture: () => !evidenceIdle() && !!cameraStreamRef.current, capture: () => captureAndUpload("CAMERA", cameraStreamRef.current) });
    scheduler.start();
    return () => scheduler.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one schedule per camera stream
  }, [attempt.id, assessment.camera?.snapshots, cameraStream]);

  // Screen snapshots: an independent schedule, only while the screen is shared.
  useEffect(() => {
    if (!assessment.screen || !screenStream) return;
    const scheduler = createSnapshotScheduler({ canCapture: () => !evidenceIdle() && !!screenStreamRef.current, capture: () => captureAndUpload("SCREEN", screenStreamRef.current) });
    scheduler.start();
    return () => scheduler.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one schedule per shared stream
  }, [attempt.id, assessment.screen, screenStream]);

  // Presence for the proctor dashboard: "this exam page is open" (not a violation), with the camera /
  // face / screen state when they are monitored. Stops once the attempt is locked, terminated or
  // closed, and when the page goes away.
  const faceState: FaceState | null =
    !faceDetection || !cameraStream ? null : faceStatus === "detected" ? "one" : faceStatus === "missing" ? "none" : faceStatus === "multiple" ? "multiple" : faceStatus === "unavailable" ? "unavailable" : null;
  const monitoringStatus: MonitoringStatus = {
    camera: assessment.camera ? (cameraStream ? "on" : cameraDenied ? "denied" : "off") : null,
    face: faceState,
    screen: assessment.screen ? (screenStatus === "sharing" ? "sharing" : screenStatus === "denied" ? "denied" : "stopped") : null,
  };
  const statusRef = useRef(monitoringStatus);
  useEffect(() => {
    statusRef.current = monitoringStatus;
  });
  const reportsStatus = !!assessment.camera || !!assessment.screen;
  const notifyStatus = usePresenceHeartbeat(attempt.id, () => closing.current || lockedRef.current, reportsStatus ? () => statusRef.current : undefined);
  const firstStatus = useRef(true);
  useEffect(() => {
    if (firstStatus.current) {
      firstStatus.current = false;
      return;
    }
    if (reportsStatus) notifyStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on a change of state only
  }, [monitoringStatus.camera, monitoringStatus.face, monitoringStatus.screen]);

  // Proctor notifications (phase 8): one-way, informational, never blocking — loaded on entry, then
  // by the attempt's notification stream with polling as the fallback; stops once the exam closes.
  const notifications = useProctorNotifications(attempt.id, () => closing.current);

  async function returnToFullscreen() {
    setFullscreenError(null);
    const r = await enterFullscreen();
    if (r !== "ok") setFullscreenError(r === "unsupported" ? FULLSCREEN_UNSUPPORTED : FULLSCREEN_DENIED);
  }

  // Close to the deadline every change is saved at once: answers count only if they reach the server
  // before time is up, so the autosave delay mustn't hold the last ones back.
  useEffect(() => {
    sync.setUrgent(deadline.current !== null && remaining > 0 && remaining <= SYNC.URGENT_SECONDS);
  }, [remaining, sync]);

  // Time up: hand everything to the server, which closes the attempt with what was saved in time.
  useEffect(() => {
    if (deadline.current !== null && remaining === 0 && !closing.current && !pausedRef.current) void submit(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once when the countdown reaches zero
  }, [remaining]);

  const current = items[index];
  if (!current) {
    return <p className="p-8 text-center text-sm text-muted-foreground">This assessment has no questions.</p>;
  }
  const id = current.q.assessmentQuestionId;
  const d = drafts[id] ?? EMPTY;
  const section = sections.find((s) => s.id === current.sectionId)!;
  const sectionLimit = sectionAnswerLimit(section.attemptRule, section.attemptCount);
  // "Attempt exactly N" sections with fewer than N answers: noted (not blocked) before submitting.
  const shortSections = sections
    .filter((s) => s.attemptRule === "EXACTLY_N" && s.attemptCount != null)
    .map((s) => ({ title: s.title, required: s.attemptCount!, answered: answeredItemsIn(s.id).size }))
    .filter((s) => s.answered < s.required);
  const multi = current.q.type === "MCQ_MULTI";
  const answeredCount = items.filter((it) => isAnswered(it.q, drafts[it.q.assessmentQuestionId], fileCount(it.q.assessmentQuestionId))).length;
  const missingFiles = items.filter((it) => it.q.response?.fileRequired && it.q.response.type !== "TEXT" && fileCount(it.q.assessmentQuestionId) === 0);
  const markedCount = items.filter((it) => drafts[it.q.assessmentQuestionId]?.marked).length;
  const mm = String(Math.floor(remaining / 60)).padStart(2, "0");
  const ss = String(remaining % 60).padStart(2, "0");
  const lowTime = remaining < 5 * 60;
  // Camera required but not on: a warning only — the questions, autosave, the timer and submission
  // carry on. The recovery check shows only while the learner has it open (it goes before the
  // fullscreen gate: its permission prompt is easier outside fullscreen).
  const cameraOff = !!assessment.camera && !cameraStream && !terminated && !paused && !locked;
  const cameraGate = cameraOff && cameraRecovery;

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      {terminated ? (
        <TerminatedScreen assessmentId={view.assessment.id} by={terminated} />
      ) : paused ? (
        <PausedScreen remaining={`${mm}:${ss}`} allSaved={!sync.hasUnsaved()} />
      ) : locked ? (
        <LockedScreen assessmentId={view.assessment.id} by={lockedBy} />
      ) : null}
      {assessment.camera && cameraGate ? (
        <CameraGate
          lost={cameraLost}
          snapshots={assessment.camera.snapshots}
          onClose={() => setCameraRecovery(false)}
          onReturn={(stream) => {
            setCameraLost(false);
            setCameraDenied(false);
            setCameraRecovery(false);
            setCameraStream(stream);
          }}
        />
      ) : null}
      {assessment.fullscreen && fullscreen !== "in" && !terminated && !paused && !locked && !cameraGate ? (
        <FullscreenGate
          exited={fullscreen === "exited"}
          supported={fullscreenOk}
          violations={focusViolations}
          maxViolations={assessment.fullscreen.maxViolations}
          action={assessment.fullscreen.action}
          error={fullscreenError}
          onReturn={() => void returnToFullscreen()}
        />
      ) : null}
      {violationAlert && !terminated && !locked ? (
        <ViolationAlert alert={violationAlert} action={assessment.focusMonitoring?.action ?? assessment.fullscreen?.action ?? "WARN"} onDismiss={() => setViolationAlert(null)} />
      ) : null}
      <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b bg-background px-4 md:px-6">
        <span className="hidden sm:block">
          <Logo collapsed />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{assessment.name}</p>
          <SaveIndicator state={saveState} attemptNumber={attempt.attemptNumber} />
        </div>
        <div
          className={cn("flex items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-sm font-semibold tabular-nums", lowTime ? "bg-red-50 text-red-700" : "bg-muted")}
          role="timer"
          aria-label={`Time remaining ${mm} minutes ${ss} seconds`}
        >
          <Clock className="size-4" /> {mm}:{ss}
        </div>
        {assessment.focusMonitoring ? (
          <span
            className={cn("hidden items-center gap-1 rounded-md px-2 py-1 text-xs font-medium md:inline-flex", focusViolations ? "bg-amber-50 text-amber-800" : "bg-muted text-muted-foreground")}
            title="Focus monitoring is on: leaving this tab or window counts as a violation."
          >
            <Eye className="size-3.5" aria-hidden /> Focus {focusViolations}/{assessment.focusMonitoring.maxViolations}
          </span>
        ) : null}
        {assessment.calculator ? (
          <div className="flex items-center gap-1" role="group" aria-label="Tools">
            <span className="hidden text-xs text-muted-foreground lg:inline">Tools</span>
            <Button variant="outline" size="sm" onClick={() => setCalculatorOpen((o) => !o)} aria-pressed={calculatorOpen} aria-label={calculatorOpen ? "Close calculator" : "Open calculator"}>
              <CalculatorIcon /> <span className="hidden sm:inline">Calculator</span>
            </Button>
          </div>
        ) : null}
        <Button onClick={() => setConfirmSubmit(true)} disabled={submitting || paused}>
          <Send /> Submit
        </Button>
      </header>
      {assessment.camera && cameraOff ? <CameraWarningBanner lost={cameraLost} denied={cameraDenied} onRestore={() => setCameraRecovery(true)} /> : null}
      {assessment.screen && screenStatus !== "sharing" && !terminated && !locked && !paused ? <ScreenShareBanner status={screenStatus} problem={screenError} onShare={() => void shareScreen()} /> : null}
      {assessment.camera && cameraStream && !terminated && !locked ? <CameraPip stream={cameraStream} face={faceStatus} snapshots={assessment.camera.snapshots} /> : null}
      {!terminated ? <ProctorNotificationCard items={notifications.items} onAcknowledge={notifications.acknowledge} calculatorOpen={!!assessment.calculator && calculatorOpen} /> : null}
      {assessment.calculator && calculatorOpen && !paused && !terminated ? <Calculator kind={assessment.calculator} onClose={() => setCalculatorOpen(false)} /> : null}

      <div className={cn("mx-auto grid w-full max-w-7xl flex-1 gap-4 p-4", assessment.showQuestionPalette && "lg:grid-cols-[1fr_18rem]")}>
        <main className="min-w-0 self-start rounded-lg border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
            <div>
              <p className="text-sm font-semibold">{section.title}</p>
              <p className="text-xs text-muted-foreground">
                {attemptRuleText(section.attemptRule as SectionAttemptRule, section.attemptCount, section.items.length)}
                {sectionLimit != null ? ` · ${answeredItemsIn(section.id).size} of ${sectionLimit} answered` : ""}
              </p>
            </div>
            <span className="text-xs text-muted-foreground">
              Question {index + 1} of {items.length}
            </span>
          </div>
          <div className="grid gap-4 p-5">
            {section.instructions && items.findIndex((it) => it.sectionId === section.id) === index ? (
              <p className="rounded-md border-l-2 border-primary bg-accent/40 px-3 py-2 text-sm">{section.instructions}</p>
            ) : null}
            {current.group ? (
              <div className="max-h-64 overflow-auto rounded-lg border bg-muted/40 px-4 py-3 text-sm leading-relaxed">
                <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {current.group.groupType === "CASE_STUDY" ? "Case" : "Passage"} · Q{current.group.number}
                </p>
                <p className="font-medium">{current.group.text}</p>
                {current.group.passage ? <p className="mt-1 whitespace-pre-line">{current.group.passage}</p> : null}
              </div>
            ) : null}
            <div className="flex items-start justify-between gap-3">
              <p className="text-base leading-relaxed whitespace-pre-line">
                <span className="mr-2 font-semibold">Q{current.q.number}.</span>
                {current.q.text}
              </p>
              <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                {current.q.marks} mark{current.q.marks === 1 ? "" : "s"}
                {current.q.negativeMarks ? ` · −${current.q.negativeMarks} if wrong` : ""}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {QUESTION_TYPES[current.q.type].label}
              {multi ? " — select all that apply" : ""}
            </p>
            <QuestionMaterials materials={[...(current.group?.materials ?? []), ...current.q.materials]} />
            {hasOptions(current.q.type) ? (
              <ul className="grid gap-2" role={multi ? "group" : "radiogroup"} aria-label={`Options for question ${current.q.number}`}>
                {current.q.options.map((o, i) => {
                  const checked = d.selected.includes(o.id);
                  return (
                    <li key={o.id}>
                      <button
                        type="button"
                        role={multi ? "checkbox" : "radio"}
                        aria-checked={checked}
                        onClick={() => edit(id, { selected: multi ? (checked ? d.selected.filter((x) => x !== o.id) : [...d.selected, o.id]) : [o.id] })}
                        className={cn("flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left text-sm transition-colors", checked ? "border-primary bg-accent/60 ring-1 ring-primary" : "hover:bg-muted/60")}
                      >
                        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium", multi && "rounded-md", checked && "border-primary bg-primary text-primary-foreground")}>
                          {String.fromCharCode(65 + i)}
                        </span>
                        {o.text}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : current.q.response?.type === "FILE" ? null : (
              <div>
                <p className="mb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Your answer</p>
                <AnswerText
                  spellCheck={assessment.spellCheck}
                  rows={current.q.type === "LONG_ANSWER" ? 12 : 5}
                  value={d.text}
                  onChange={(e) => edit(id, { text: e.target.value })}
                  placeholder="Type your answer…"
                  aria-label={`Answer for question ${current.q.number}`}
                />
                <p className="mt-1 text-right text-xs text-muted-foreground">{d.text.trim() ? d.text.trim().split(/\s+/).length : 0} words</p>
              </div>
            )}
            {current.q.response && current.q.response.type !== "TEXT" ? (
              <AnswerFiles
                key={id}
                attemptId={attempt.id}
                assessmentQuestionId={id}
                questionLabel={`question ${current.q.number}`}
                config={current.q.response}
                files={files[id] ?? []}
                onChange={(list) => setFiles((m) => ({ ...m, [id]: list }))}
                onClosed={closed}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3">
            <div className="flex gap-2">
              {assessment.allowMarkForReview ? (
                <Button variant="outline" onClick={() => edit(id, { marked: !d.marked })} aria-pressed={d.marked}>
                  <Bookmark className={cn(d.marked && "fill-current")} /> {d.marked ? "Unmark review" : "Mark for review"}
                </Button>
              ) : null}
              <Button variant="ghost" disabled={!d.selected.length && !d.text} onClick={() => edit(id, { selected: [], text: "" })}>
                <Eraser /> Clear response
              </Button>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" disabled={index === 0} onClick={() => goTo(index - 1)}>
                <ChevronLeft /> Previous
              </Button>
              {index < items.length - 1 ? (
                <Button onClick={() => goTo(index + 1)}>
                  Save & Next <ChevronRight />
                </Button>
              ) : (
                <Button onClick={() => setConfirmSubmit(true)} disabled={submitting}>
                  <Send /> Finish
                </Button>
              )}
            </div>
          </div>
        </main>

        {assessment.showQuestionPalette ? (
          <aside className="rounded-lg border bg-card p-4 lg:sticky lg:top-18 lg:self-start" aria-label="Question navigation">
            <p className="text-sm font-semibold">Question navigation</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {answeredCount} answered · {items.length - answeredCount} remaining{markedCount ? ` · ${markedCount} marked` : ""}
            </p>
            <div className="mt-3 grid max-h-[55vh] gap-3 overflow-auto">
              {sections.map((s) => {
                const sItems = items.map((it, i) => ({ it, i })).filter(({ it }) => it.sectionId === s.id);
                return (
                  <div key={s.id}>
                    <button type="button" className="mb-1.5 text-left text-[11px] font-medium tracking-wide text-muted-foreground uppercase hover:text-foreground" onClick={() => goTo(sItems[0]?.i ?? 0)}>
                      {s.title}
                    </button>
                    <div className="grid grid-cols-6 gap-1.5">
                      {sItems.map(({ it, i }) => {
                        const qid = it.q.assessmentQuestionId;
                        const answered = isAnswered(it.q, drafts[qid], fileCount(qid));
                        const isMarked = !!drafts[qid]?.marked;
                        const seen = visited.has(qid);
                        return (
                          <button
                            key={qid}
                            type="button"
                            onClick={() => goTo(i)}
                            aria-label={`Question ${it.q.number}${answered ? ", answered" : ""}${isMarked ? ", marked for review" : ""}`}
                            aria-current={i === index ? "true" : undefined}
                            className={cn(
                              "relative h-8 rounded-md border text-[11px] font-medium tabular-nums",
                              answered ? "border-emerald-600 bg-emerald-600 text-white" : seen ? "border-amber-300 bg-amber-50 text-amber-900" : "bg-background text-muted-foreground",
                              isMarked && "ring-2 ring-violet-500 ring-offset-1",
                              i === index && "outline-2 outline-offset-2 outline-primary",
                            )}
                          >
                            {it.q.number}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            <ul className="mt-4 grid gap-1.5 border-t pt-3 text-xs text-muted-foreground">
              <li className="flex items-center gap-2"><span className="size-3 rounded-sm bg-emerald-600" /> Answered</li>
              <li className="flex items-center gap-2"><span className="size-3 rounded-sm border border-amber-300 bg-amber-50" /> Visited, not answered</li>
              <li className="flex items-center gap-2"><span className="size-3 rounded-sm border" /> Not visited</li>
              <li className="flex items-center gap-2"><span className="size-3 rounded-sm ring-2 ring-violet-500" /> Marked for review</li>
            </ul>
          </aside>
        ) : null}
      </div>

      <Dialog open={confirmSubmit} onOpenChange={(o) => !submitting && setConfirmSubmit(o)}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Submit assessment?</DialogTitle>
            <DialogDescription>
              You have answered {answeredCount} of {items.length} questions{markedCount ? ` and marked ${markedCount} for review` : ""}. You can’t change your answers after submitting.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-64 overflow-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-1.5 text-left font-medium">Question</th>
                  <th className="px-3 py-1.5 text-left font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => {
                  const qd = drafts[it.q.assessmentQuestionId];
                  const answered = isAnswered(it.q, qd, fileCount(it.q.assessmentQuestionId));
                  return (
                    <tr key={it.q.assessmentQuestionId} className="border-t">
                      <td className="px-3 py-1.5 font-medium tabular-nums">
                        <button
                          type="button"
                          className="hover:underline"
                          onClick={() => {
                            setConfirmSubmit(false);
                            goTo(i);
                          }}
                        >
                          Q{it.q.number}
                        </button>
                      </td>
                      <td className={cn("px-3 py-1.5", answered ? "text-emerald-700" : "text-muted-foreground")}>
                        {answered ? "Answered" : "Not answered"}
                        {qd?.marked ? <span className="ml-2 text-violet-700">· Marked for review</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {shortSections.map((s) => (
            <p key={s.title} className="flex items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200 ring-inset" role="note">
              <AlertTriangle className="size-4 shrink-0" /> “{s.title}” asks you to attempt exactly {s.required}; you have answered {s.answered}.
            </p>
          ))}
          {missingFiles.length ? (
            <p className="flex items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200 ring-inset" role="alert">
              <AlertTriangle className="size-4 shrink-0" /> Upload the required file for {missingFiles.map((it) => `Q${it.q.number}`).join(", ")} before submitting.
            </p>
          ) : null}
          {saveState.kind === "error" ? (
            <p className="flex items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200 ring-inset" role="alert">
              <AlertTriangle className="size-4 shrink-0" /> Some answers aren’t saved yet. Submitting sends them now.
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmSubmit(false)} disabled={submitting}>
              Keep working
            </Button>
            <Button onClick={() => void submit()} disabled={submitting || missingFiles.length > 0}>
              {submitting ? "Submitting…" : "Submit assessment"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SaveIndicator({ state, attemptNumber }: { state: SaveState; attemptNumber: number }) {
  const suffix = ` · Attempt #${attemptNumber}`;
  if (state.kind === "error") {
    return (
      <p className="flex items-center gap-1 text-xs text-red-700" role="alert">
        <CloudOff className="size-3.5" /> {state.message}
      </p>
    );
  }
  return (
    <p className="flex items-center gap-1 text-xs text-muted-foreground" aria-live="polite" data-save-state={state.kind}>
      {state.kind === "saving" ? (
        <>
          <Loader2 className="size-3.5 animate-spin" /> Saving…
        </>
      ) : state.kind === "pending" ? (
        <>
          <CloudCheck className="size-3.5 text-amber-600" /> Unsaved changes
        </>
      ) : (
        <>
          <CloudCheck className="size-3.5 text-emerald-600" /> {state.at ? `All answers saved · ${formatTime(state.at.toISOString())}` : "Answers save automatically"}
        </>
      )}
      {suffix}
    </p>
  );
}

/**
 * Shown over the whole exam while the administrator has paused the assessment: nothing can be
 * answered, the timer stands still, and the screen continues by itself when the assessment resumes.
 */
function PausedScreen({ remaining, allSaved }: { remaining: string; allSaved: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-4 backdrop-blur-sm" role="alertdialog" aria-modal="true" aria-labelledby="paused-title" aria-describedby="paused-body">
      <div className="w-full max-w-md rounded-xl border bg-card p-8 text-center shadow-sm">
        <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-amber-50 text-amber-700">
          <PauseCircle className="size-6" aria-hidden />
        </span>
        <h2 id="paused-title" className="mt-4 text-xl font-semibold tracking-tight">
          Assessment Paused
        </h2>
        <div id="paused-body" className="mt-2 grid gap-2 text-sm text-muted-foreground">
          <p>The administrator has temporarily paused this assessment. Your exam timer is paused.</p>
          <p>{allSaved ? "Your answers have been saved." : "Your latest changes will be saved as soon as the assessment resumes."}</p>
          <p>Please wait — the assessment continues here automatically when it resumes.</p>
        </div>
        <p className="mt-5 inline-flex items-center gap-1.5 rounded-md bg-muted px-3 py-1.5 font-mono text-sm font-semibold tabular-nums" aria-label={`Time remaining ${remaining}`}>
          <Clock className="size-4" aria-hidden /> {remaining} remaining
        </p>
      </div>
    </div>
  );
}

/**
 * Shown over the whole exam once the attempt is terminated (violation limit, proctor or administrator).
 * The attempt can't be continued or submitted; the learner goes back to the assessment page.
 */
function TerminatedScreen({ assessmentId, by }: { assessmentId: string; by: TerminatedBy }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-4 backdrop-blur-sm" role="alertdialog" aria-modal="true" aria-labelledby="terminated-title" aria-describedby="terminated-body">
      <div className="w-full max-w-md rounded-xl border bg-card p-8 text-center shadow-sm">
        <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-red-50 text-red-600">
          <Ban className="size-6" aria-hidden />
        </span>
        <h2 id="terminated-title" className="mt-4 text-xl font-semibold tracking-tight">
          Assessment Terminated
        </h2>
        <div id="terminated-body" className="mt-2 grid gap-2 text-sm text-muted-foreground">
          <p>{TERMINATION_MESSAGE[by]}</p>
          <p>Your saved responses have been recorded.</p>
          <p>You can no longer continue this attempt.</p>
        </div>
        <Link href={`/learner/assessment/${assessmentId}`} className="mt-6 inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          Back to the assessment
        </Link>
      </div>
    </div>
  );
}

/** Shown when the learner comes back after leaving the exam (focus monitoring), with the count. */
/**
 * PROCTORING ALERT: a newly counted violation (tab / window switch, fullscreen exit, copy / cut /
 * paste) — prominent, at the top of the screen, but never in the way: the questions, answering,
 * autosave, navigation, the timer and submission all carry on. It stays until the learner closes it
 * (or the next violation replaces it).
 */
function ViolationAlert({ alert, action, onDismiss }: { alert: LearnerViolationNotice; action: "LOCK" | "TERMINATE" | "WARN"; onDismiss: () => void }) {
  const left = alert.max - alert.violation;
  return (
    <div
      role="alert"
      aria-live="assertive"
      data-violation-alert={alert.violation}
      className="fixed top-16 left-1/2 z-40 w-[min(34rem,calc(100vw-2rem))] -translate-x-1/2 overflow-hidden rounded-xl border-2 border-red-600 bg-card shadow-2xl"
    >
      <div className="flex items-center gap-2 bg-red-600 px-4 py-2 text-sm font-bold tracking-wider text-white uppercase">
        <AlertTriangle className="size-4" aria-hidden /> Proctoring alert
      </div>
      <div className="flex items-start gap-4 p-4">
        <div className="min-w-0 flex-1">
          <p className="text-lg font-semibold">{alert.what}</p>
          {alert.max > 0 ? (
            <p className="mt-0.5 text-base font-medium text-red-700">
              Violation {alert.violation} of {alert.max}
            </p>
          ) : null}
          <p className="mt-1 text-sm text-muted-foreground">
            Return to the assessment and stay on this screen.{" "}
            {action === "WARN" || left <= 0
              ? "Each violation is recorded for the proctor."
              : `${left === 1 ? "One more" : `${left} more`} and your exam will be ${action === "LOCK" ? "locked" : "terminated"}.`}{" "}
            Your answers are saved and the timer keeps running.
          </p>
        </div>
        <Button onClick={onDismiss} className="shrink-0">
          OK
        </Button>
      </div>
    </div>
  );
}

/** Shown once focus monitoring has locked the attempt: nothing more can be answered or submitted. */
function LockedScreen({ assessmentId, by }: { assessmentId: string; by: LockedBy }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-4 backdrop-blur-sm" role="alertdialog" aria-modal="true" aria-labelledby="locked-title" aria-describedby="locked-body">
      <div className="w-full max-w-md rounded-xl border bg-card p-8 text-center shadow-sm">
        <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-amber-50 text-amber-700">
          <Lock className="size-6" aria-hidden />
        </span>
        <h2 id="locked-title" className="mt-4 text-xl font-semibold tracking-tight">
          Exam Locked
        </h2>
        <div id="locked-body" className="mt-2 grid gap-2 text-sm text-muted-foreground">
          <p>{LOCK_MESSAGE[by]}</p>
          <p>Your saved answers are kept. You can no longer change or submit them.</p>
          <p>Please contact your administrator.</p>
        </div>
        <Link href={`/learner/assessment/${assessmentId}`} className="mt-6 inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          Back to the assessment
        </Link>
      </div>
    </div>
  );
}
