import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Prisma-generated client
    "src/generated/**",
    // Phase 1–3 database-backed UI, parked outside the router
    "legacy/**",
    // Self-hosted MediaPipe runtime, copied from node_modules by scripts/copy-mediapipe-assets.mjs
    "public/vendor/**",
    // Load-test harness: k6 scripts (k6 globals) and the separate Playwright package
    "loadtest/**",
  ]),
]);

export default eslintConfig;
