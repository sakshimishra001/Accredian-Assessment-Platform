import "server-only";
import { DomainError, type FieldErrors } from "@/lib/errors";
import { DATABASE_BUSY_MESSAGE, isDatabaseBusy } from "./db-busy";

export type ActionResult<T = undefined> =
  | { ok: true; data?: T; message?: string }
  /** retryable: nothing was changed and the same call may simply be repeated shortly (the database was busy). */
  | { ok: false; error: string; fieldErrors?: FieldErrors; retryable?: true };

/** Initial state for useActionState. */
export type FormState = ActionResult | null;

/**
 * Run a mutation and translate expected (domain) failures into a result the form can show.
 * Unexpected errors are logged and replaced with a generic message.
 */
export async function runAction<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, error: err.message, fieldErrors: err.fieldErrors };
    if (isDatabaseBusy(err)) {
      console.warn(JSON.stringify({ evt: "db.busy", code: (err as { code: string }).code }));
      return { ok: false, error: DATABASE_BUSY_MESSAGE, retryable: true };
    }
    console.error("[action] unexpected error", err);
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

/** FormData → plain object. Repeated keys keep the last value (used for checkbox + hidden fallback). */
export function formToObject(formData: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of formData.entries()) {
    if (key.startsWith("$ACTION")) continue;
    if (typeof value === "string") out[key] = value;
  }
  return out;
}
