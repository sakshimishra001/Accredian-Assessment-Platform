import { livenessResponse } from "@/server/health";

/** Liveness: the web process answers. Checks no dependency (see src/server/health.ts). */
export const dynamic = "force-dynamic";

export function GET() {
  return livenessResponse();
}
