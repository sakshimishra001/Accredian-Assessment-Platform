// PREPARED — NOT EXECUTED. Phase 3B.1 staging authentication soak runner.
// Run ONLY from a temporary folder OUTSIDE the repository, against the approved STAGING project.
// Reads a Vercel *development* OIDC token from a file (written by `vercel env pull`), re-read on
// every call ("latest token" supplier). Never logs tokens. Writes JSON lines to soak-log.jsonl.
//
// Usage (after the gate opens):
//   node auth-soak.mjs --token-file ./.env.vercel-dev --instance <P>:asia-south1:aap-stg-auth-pg16 \
//     --db spike --user sa-web-stg@<P>.iam --project-number <N> --pool vercel-stg --provider vercel-oidc \
//     --sa sa-web-stg@<P>.iam.gserviceaccount.com --hours 3
// Fault injection: create a file named FAULT in the working folder to make the token supplier fail
// (simulates "no token available" / expired token); delete it to recover.
import fs from "node:fs";
import { parseArgs } from "node:util";
import pg from "pg";
import { Connector, AuthTypes, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { ExternalAccountClient } from "google-auth-library";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.ts"; // minimal spike schema (no application models)

const { values: a } = parseArgs({
  options: {
    "token-file": { type: "string" }, instance: { type: "string" }, db: { type: "string" }, user: { type: "string" },
    "project-number": { type: "string" }, pool: { type: "string" }, provider: { type: "string" }, sa: { type: "string" },
    hours: { type: "string", default: "3" },
  },
});
const log = (event, extra = {}) => fs.appendFileSync("soak-log.jsonl", JSON.stringify({ t: new Date().toISOString(), event, ...extra }) + "\n");
const stats = { supplierCalls: 0, supplierFailures: 0, queries: 0, queryFailures: 0, poolsCreated: 0, errors: {} };

function readToken() {
  if (fs.existsSync("FAULT")) throw new Error("FAULT_INJECTED");
  const line = fs.readFileSync(a["token-file"], "utf8").split(/\r?\n/).find((l) => l.startsWith("VERCEL_OIDC_TOKEN="));
  if (!line) throw new Error("NO_TOKEN_IN_FILE");
  const token = line.slice("VERCEL_OIDC_TOKEN=".length).replace(/^"|"$/g, "");
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  if (claims.exp * 1000 < Date.now()) throw new Error("TOKEN_EXPIRED");
  return { token, exp: claims.exp };
}

const auth = ExternalAccountClient.fromJSON({
  type: "external_account",
  audience: `//iam.googleapis.com/projects/${a["project-number"]}/locations/global/workloadIdentityPools/${a.pool}/providers/${a.provider}`,
  subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
  token_url: "https://sts.googleapis.com/v1/token",
  service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${a.sa}:generateAccessToken`,
  scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  subject_token_supplier: {
    getSubjectToken: async () => {
      stats.supplierCalls++;
      try {
        const { token, exp } = readToken();
        log("supplier_ok", { expInMin: Math.round((exp * 1000 - Date.now()) / 60000) });
        return token;
      } catch (e) {
        stats.supplierFailures++;
        log("supplier_fail", { reason: e.message });
        throw e;
      }
    },
  },
});

const connector = new Connector({ auth });
process.on("unhandledRejection", (e) => log("unhandled_rejection", { reason: String(e?.message ?? e).slice(0, 120) }));

async function newClient() {
  const opts = await connector.getOptions({ instanceConnectionName: a.instance, ipType: IpAddressTypes.PUBLIC, authType: AuthTypes.IAM });
  const pool = new pg.Pool({ ...opts, user: a.user, database: a.db, max: 3, idleTimeoutMillis: 5000 });
  stats.poolsCreated++;
  return { pool, prisma: new PrismaClient({ adapter: new PrismaPg(pool) }) };
}

const end = Date.now() + Number(a.hours) * 3600_000;
log("start", { hours: Number(a.hours) });
let client = await newClient();
let lastNewPool = Date.now();
while (Date.now() < end) {
  const t0 = Date.now();
  try {
    if (Date.now() - lastNewPool > 10 * 60_000) {
      await client.prisma.$disconnect().catch(() => {});
      await client.pool.end().catch(() => {});
      client = await newClient();
      lastNewPool = Date.now();
      log("pool_recreated");
    }
    const r = await client.prisma.$queryRaw`SELECT current_user::text AS u`;
    await client.prisma.$executeRaw`INSERT INTO spike.heartbeat (note) VALUES ('soak')`;
    stats.queries++;
    log("query_ok", { ms: Date.now() - t0, user: r[0]?.u });
  } catch (e) {
    stats.queryFailures++;
    const code = e?.code ?? e?.name ?? "ERR";
    stats.errors[code] = (stats.errors[code] ?? 0) + 1;
    log("query_fail", { ms: Date.now() - t0, code, msg: String(e?.message ?? e).slice(0, 160) });
  }
  await new Promise((r) => setTimeout(r, 30_000));
}
log("finish", stats);
await client.prisma.$disconnect().catch(() => {});
await client.pool.end().catch(() => {});
connector.close();
console.log(JSON.stringify(stats));
