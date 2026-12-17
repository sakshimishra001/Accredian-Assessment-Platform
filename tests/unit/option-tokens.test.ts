import { describe, expect, it } from "vitest";
import { decodeSecret } from "@/server/env";
import { optionToken, resolveOptionTokens, TOKEN_LENGTH } from "@/server/security/option-tokens";

/*
 * Opaque per-attempt option tokens (security/option-tokens.ts): stable within an attempt, different
 * across attempts and questions, unforgeable without the key, and no clue to the option order.
 */

const KEY = Buffer.alloc(32, 0x5a);
const OTHER_KEY = Buffer.alloc(32, 0x3c);
// Ids like the app's: created in order, so they sort in creation order.
const ids = (n: number, base = "cmabc0000") => Array.from({ length: n }, (_, i) => `${base}${String(i).padStart(4, "0")}xyzrandom`);

describe("option tokens", () => {
  it("are the same for the same option in the same attempt, and look like nothing but random text", () => {
    const t = optionToken(KEY, "attempt-1", "q-1", "opt-1");
    expect(optionToken(KEY, "attempt-1", "q-1", "opt-1")).toBe(t);
    expect(t).toHaveLength(TOKEN_LENGTH);
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(t).not.toContain("opt-1");
  });

  it("differ across attempts, questions, options and keys", () => {
    const t = optionToken(KEY, "attempt-1", "q-1", "opt-1");
    expect(new Set([t, optionToken(KEY, "attempt-2", "q-1", "opt-1"), optionToken(KEY, "attempt-1", "q-2", "opt-1"), optionToken(KEY, "attempt-1", "q-1", "opt-2"), optionToken(OTHER_KEY, "attempt-1", "q-1", "opt-1")]).size).toBe(5);
  });

  it("map back to option ids only for their own attempt and question", () => {
    const options = ids(4);
    const tokens = options.map((o) => optionToken(KEY, "attempt-1", "q-1", o));
    expect(resolveOptionTokens(KEY, "attempt-1", "q-1", options, [tokens[2], tokens[0]])).toEqual([options[2], options[0]]);
    // Another attempt's token, another question's token, another key's token: unknown.
    expect(resolveOptionTokens(KEY, "attempt-1", "q-1", options, [optionToken(KEY, "attempt-2", "q-1", options[1])])).toEqual([null]);
    expect(resolveOptionTokens(KEY, "attempt-1", "q-1", options, [optionToken(KEY, "attempt-1", "q-2", options[1])])).toEqual([null]);
    expect(resolveOptionTokens(KEY, "attempt-1", "q-1", options, [optionToken(OTHER_KEY, "attempt-1", "q-1", options[1])])).toEqual([null]);
  });

  it("refuse tampered, malformed and raw-id input", () => {
    const options = ids(3);
    const good = optionToken(KEY, "attempt-1", "q-1", options[0]);
    const flipped = good.slice(0, -1) + (good.endsWith("A") ? "B" : "A");
    const bad = [flipped, good.slice(0, -1), `${good}x`, "", options[0], "é".repeat(TOKEN_LENGTH), 42 as unknown as string];
    expect(resolveOptionTokens(KEY, "attempt-1", "q-1", options, bad)).toEqual(bad.map(() => null));
  });

  it("sorting the tokens doesn't give back the creation order (it comes out in creation order no more often than chance)", () => {
    const n = 4; // 4! = 24 orders: by chance 1 in 24
    let inOrder = 0;
    const trials = 2_400;
    for (let t = 0; t < trials; t++) {
      const options = ids(n, `cmq${t.toString(36).padStart(5, "0")}`);
      const tokens = options.map((o) => ({ o, token: optionToken(KEY, `attempt-${t}`, "q", o) }));
      const sorted = [...tokens].sort((a, b) => (a.token < b.token ? -1 : 1)).map((x) => x.o);
      if (sorted.every((o, i) => o === options[i])) inOrder++;
    }
    // Expected ≈ 100 (1/24 of 2,400); a leak would put it near 2,400.
    expect(inOrder).toBeGreaterThan(50);
    expect(inOrder).toBeLessThan(170);
  });

  it("the key is read from hex or base64; anything else gives no key bytes", () => {
    expect(decodeSecret("ab".repeat(32))).toHaveLength(32);
    expect(decodeSecret(Buffer.alloc(32, 1).toString("base64"))).toHaveLength(32);
    expect(decodeSecret(Buffer.alloc(32, 1).toString("base64url"))).toHaveLength(32);
    expect(decodeSecret("not a key!")).toHaveLength(0);
  });
});
