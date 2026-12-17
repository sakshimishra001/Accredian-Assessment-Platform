import { describe, expect, it } from "vitest";
import { isStringArray, StoredDataError, toStringArray } from "@/lib/json-arrays";

const FIELD = "AttemptResponse.selectedOptionIds";

describe("toStringArray", () => {
  it("returns a string array unchanged (PostgreSQL text[] and MySQL JSON arrays read alike)", () => {
    const ids = ["opt-1", "opt-2"];
    expect(toStringArray(ids, FIELD)).toBe(ids);
    expect(toStringArray([], FIELD)).toEqual([]);
    expect(toStringArray(["pdf", "docx"], "PaperQuestion.allowedFileTypes")).toEqual(["pdf", "docx"]);
    expect(toStringArray(["", "é", "🙂"], FIELD)).toEqual(["", "é", "🙂"]);
  });

  it.each([
    ["null", null, "null"],
    ["undefined", undefined, "a undefined"],
    ["a string", "opt-1", "a string"],
    ["a number", 3, "a number"],
    ["an object", { 0: "opt-1" }, "an object"],
    ["a JSON string of an array", '["opt-1"]', "a string"],
    ["an array with a number", ["opt-1", 2], "an array whose item 1 is a number"],
    ["an array with null", [null], "an array whose item 0 is null"],
    ["a nested array", [["opt-1"]], "an array whose item 0 is an array"],
  ])("rejects %s with a StoredDataError naming the field", (_label, value, description) => {
    let error: unknown;
    try {
      toStringArray(value, FIELD);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(StoredDataError);
    expect((error as Error).message).toBe(`${FIELD} must be an array of strings, but the stored value is ${description}.`);
  });

  it("never puts the stored value itself in the message (it may be learner data)", () => {
    expect(() => toStringArray(["secret answer", 42], FIELD)).toThrow(/item 1 is a number/);
    expect(() => toStringArray("secret answer", FIELD)).not.toThrow(/secret/);
  });

  it("is an internal error, not a user-facing domain error", () => {
    const error = new StoredDataError("x");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("StoredDataError");
  });

  it("isStringArray is a type guard for the same rule", () => {
    expect(isStringArray(["a"])).toBe(true);
    expect(isStringArray([])).toBe(true);
    expect(isStringArray(["a", 1])).toBe(false);
    expect(isStringArray(null)).toBe(false);
  });
});
