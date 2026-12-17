import { Prisma } from "@/generated/prisma/client";

/** Which unique constraint a P2002 error reports: the index name, and/or its columns. */
export interface UniqueViolation {
  index: string | null;
  fields: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => v.replace(/^"|"$/g, "")) : [];

/**
 * The constraint behind a unique violation (P2002), read from its structured metadata only.
 *
 * Prisma 7 driver adapters report it as `meta.driverAdapterError.cause.constraint`: `{ index }`
 * (PostgreSQL when the server names the constraint; MySQL always) or `{ fields }` (PostgreSQL
 * otherwise). Older engines used `meta.target` (index name or column list). The error message is
 * never used: on MySQL it contains the duplicate value itself ("Duplicate entry 'Decode 2026' for
 * key …"), which could be mistaken for a column name. Returns null for any other error.
 */
export function uniqueViolation(err: unknown): UniqueViolation | null {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") return null;
  const meta: unknown = err.meta;
  const adapterError = isRecord(meta) ? meta.driverAdapterError : undefined;
  const cause = isRecord(adapterError) ? adapterError.cause : undefined;
  const constraint = isRecord(cause) ? cause.constraint : undefined;
  if (isRecord(constraint)) {
    return { index: typeof constraint.index === "string" ? constraint.index : null, fields: strings(constraint.fields) };
  }
  const target = isRecord(meta) ? meta.target : undefined;
  if (typeof target === "string") return { index: target, fields: [] };
  return { index: null, fields: strings(target) };
}
