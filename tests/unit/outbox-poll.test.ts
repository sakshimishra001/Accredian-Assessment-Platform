import { describe, expect, it } from "vitest";
import { OUTBOX_POLL_DEFAULT_SECONDS, OUTBOX_POLL_MAX_SECONDS, OUTBOX_POLL_MIN_SECONDS, outboxPollMs } from "@/server/email/outbox-poll";

/** Node runs a setTimeout delay above this (or NaN, or negative) after 1 ms. */
const NODE_MAX_TIMEOUT_MS = 2 ** 31 - 1;

describe("OUTBOX_POLL_SECONDS", () => {
  it("unset: the default of 30 s", () => {
    expect(OUTBOX_POLL_DEFAULT_SECONDS).toBe(30);
    expect(outboxPollMs(undefined)).toBe(30_000);
  });

  it.each([
    ["5", 5_000],
    ["30", 30_000],
    [" 60 ", 60_000],
    ["7.5", 7_500],
    ["86400", 86_400_000],
  ])("valid %j → %i ms", (raw, ms) => {
    expect(outboxPollMs(raw)).toBe(ms);
  });

  it.each(["abc", "", "   ", "30s", "1e3", "0x10", "+30", "-30", "30,5", "NaN"])("non-numeric %j is refused, not defaulted", (raw) => {
    expect(() => outboxPollMs(raw)).toThrow(/^OUTBOX_POLL_SECONDS must be a number of seconds from 5 to 86400/);
  });

  it.each(["Infinity", "-Infinity", "9".repeat(400)])("non-finite %j is refused", (raw) => {
    expect(() => outboxPollMs(raw)).toThrow(/^OUTBOX_POLL_SECONDS must be/);
  });

  it.each(["0", "1", "4", "4.999"])("below the 5 s minimum %j is refused", (raw) => {
    expect(() => outboxPollMs(raw)).toThrow(/^OUTBOX_POLL_SECONDS must be/);
  });

  it.each(["86401", "2147484", "100000000"])("above the 1-day maximum %j is refused (Node would fire a too-large delay after 1 ms)", (raw) => {
    expect(() => outboxPollMs(raw)).toThrow(/^OUTBOX_POLL_SECONDS must be/);
  });

  it("the message is one line, names the value (shortened) and never a stack", () => {
    let message = "";
    try {
      outboxPollMs("x".repeat(100));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("\n");
    expect(message).toContain(`"${"x".repeat(32)}…"`);
    expect(message).not.toContain("x".repeat(33));
  });

  it("no accepted value can poll rapidly: every result is a delay Node honours, at least 5 s", () => {
    const candidates = [undefined, "5", "5.0001", "30", "999", "86400", "86399.999", "0005"];
    for (const raw of candidates) {
      const ms = outboxPollMs(raw);
      expect(Number.isFinite(ms)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(OUTBOX_POLL_MIN_SECONDS * 1000);
      expect(ms).toBeLessThanOrEqual(OUTBOX_POLL_MAX_SECONDS * 1000);
      expect(ms).toBeLessThanOrEqual(NODE_MAX_TIMEOUT_MS);
    }
  });
});
