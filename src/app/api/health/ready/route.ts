import { checkReadiness, readinessResponse } from "@/server/health";

/** Readiness: the database answers a trivial query in time (see src/server/health.ts). */
export const dynamic = "force-dynamic";

export async function GET() {
  const result = await checkReadiness(async () => {
    // Loaded here so a database client that can't be created (bad configuration) reports "not ready".
    const { db } = await import("@/server/db");
    await db.$queryRaw`SELECT 1`;
  });
  return readinessResponse(result);
}
