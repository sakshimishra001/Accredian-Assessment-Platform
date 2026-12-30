import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Face detector loading: MediaPipe's WASM runtime binds console.error once, when its loader script
 * runs inside FaceDetector.createFromOptions, and later writes informational lines through it
 * (e.g. "INFO: Created TensorFlow Lite XNNPACK delegate for CPU." on the first detectForVideo).
 * The Next.js dev overlay reported that line as an error at detectForVideo. The mock below binds
 * console.error at the same moment the real loader does.
 */

const wasm: { err?: (...args: unknown[]) => void } = {};
const createFromOptions = vi.fn(async (_fileset: unknown, options: unknown) => {
  wasm.err = console.error.bind(console); // what vision_wasm_internal.js does at load
  return { options, detectForVideo: vi.fn(() => ({ detections: [] })) };
});

vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: vi.fn(async (path: string) => ({ path })) },
  FaceDetector: { createFromOptions },
}));

const { isMediaPipeInfoLog, loadFaceDetector } = await import("../../src/app/learner/(portal)/assessment/[id]/face-detector");

describe("MediaPipe informational logs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("matches only TFLite INFO lines and glog info lines", () => {
    expect(isMediaPipeInfoLog(["INFO: Created TensorFlow Lite XNNPACK delegate for CPU."])).toBe(true);
    expect(isMediaPipeInfoLog(["I1230 12:00:00.000000 1 gl_context.cc:369] GL version"])).toBe(true);
    for (const kept of [
      "W1230 12:00:00.000000 1 calculator.cc] warning",
      "E1230 12:00:00.000000 1 graph.cc] failure",
      "ERROR: Failed to apply delegate",
      "INFORMATION is not a log prefix",
      "Something else",
    ]) {
      expect(isMediaPipeInfoLog([kept])).toBe(false);
    }
    expect(isMediaPipeInfoLog([new Error("INFO: not a string")])).toBe(false);
    expect(isMediaPipeInfoLog([])).toBe(false);
  });

  it("loading routes MediaPipe INFO lines to console.info, keeps real errors on console.error, and restores console.error", async () => {
    const before = console.error;
    const errorSpy = vi.fn();
    console.error = errorSpy;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const detector = await loadFaceDetector();
      // Detector options are unchanged: face detection still runs in VIDEO mode on the CPU.
      expect(createFromOptions).toHaveBeenCalledTimes(1);
      expect(detector).toMatchObject({ options: { runningMode: "VIDEO", baseOptions: { delegate: "CPU" }, minDetectionConfidence: 0.5 } });
      // The app's console.error is back to what it was once loading settled.
      expect(console.error).toBe(errorSpy);

      // Later, during detectForVideo, the WASM runtime logs through its bound copy.
      wasm.err!("INFO: Created TensorFlow Lite XNNPACK delegate for CPU.");
      wasm.err!("E1230 12:00:00.000000 1 graph.cc] real failure");
      expect(infoSpy).toHaveBeenCalledWith("INFO: Created TensorFlow Lite XNNPACK delegate for CPU.");
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("E1230 12:00:00.000000 1 graph.cc] real failure");

      // Other code's errors are never filtered.
      console.error("INFO: from the app");
      expect(errorSpy).toHaveBeenLastCalledWith("INFO: from the app");
    } finally {
      console.error = before;
    }
  });
});
