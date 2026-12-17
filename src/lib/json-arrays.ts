/**
 * List columns stored as arrays of strings: `AttemptResponse.selectedOptionIds` and
 * `PaperQuestion.allowedFileTypes`. PostgreSQL stores them as `text[]` (Prisma returns `string[]`);
 * the MySQL schema stores them as JSON arrays (Prisma returns `JsonValue`). Every read goes through
 * `toStringArray`, so the rest of the code always gets a checked `string[]`, whichever database
 * is behind it.
 */

/** Stored data isn't in the shape the application wrote. An internal fault, never a user error. */
export class StoredDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoredDataError";
  }
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The kind of a value, for an error message. Never includes the value itself (it may be learner data). */
function kind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** What is wrong with a value that isn't an array of strings. */
function describe(value: unknown): string {
  if (!Array.isArray(value)) return kind(value);
  const index = value.findIndex((item) => typeof item !== "string");
  return `an array whose item ${index} is ${kind(value[index])}`;
}

/**
 * The value as an array of strings, or a `StoredDataError` naming the field (e.g.
 * "AttemptResponse.selectedOptionIds") when it is anything else.
 */
export function toStringArray(value: unknown, field: string): string[] {
  if (isStringArray(value)) return value;
  throw new StoredDataError(`${field} must be an array of strings, but the stored value is ${describe(value)}.`);
}
