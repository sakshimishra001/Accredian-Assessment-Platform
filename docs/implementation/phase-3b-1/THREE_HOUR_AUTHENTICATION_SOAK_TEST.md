# Phase 3B.1 — Three-Hour Authentication Soak Test

**Labels:**
- **[LIVE]** verified by live staging test
- **[LOCAL]** verified by local test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[BLOCKED]**
- **[REC]** recommendation

## Outcome: NOT RUN

| | |
|---|---|
| Start / finish | — |
| Token refresh attempts | — |
| Connector refresh attempts | — |
| Connection / query success / failure | — |
| Error categories | — |
| Recovery time | — |
| Expired-token failures | — |

**Reason:** [BLOCKED] by the prerequisite gate (no approved staging project, billing, budget, Vercel identifiers or tools). **No result is claimed.**

## Why a local soak would not be sufficient even after the gate opens
| Pass criterion | Local soak with a development token (12 h) | Deployed staging function (2 h header tokens) |
|---|---|---|
| Initial authentication succeeds | Testable | Testable |
| Background refresh succeeds | Testable (certificate refresh roughly hourly) | Testable |
| **No expired token used for a required refresh** | **Not representative.** The development token lives 12 h, longer than the soak, so natural expiry never happens. Only fault injection (`FAULT` file, simulating no or expired token) is possible | Representative: 2 h tokens, refresh outside requests |
| Connections stay usable | Testable | Testable |
| Refresh failure handled safely | Testable via fault injection | Testable |
| Recovery without intervention | Partly: recovery after `FAULT` removal; a real expiry needs a manual `vercel env pull` | Representative: the next request supplies a fresh token |
| No long-lived key | Testable | Testable |

**Conclusion [REC]:**
- **Step 1 (once the gate opens):** run the **local 3-hour soak** ([spikes/auth-soak.mjs](spikes/auth-soak.mjs)). It proves the Google side end to end with a genuine Vercel-issued development token: WIF, IAM Credentials, connector, IAM DB login, Prisma, pool recreation, certificate refresh, fault injection and recovery. Record the results in this document.
- **Step 2 (needs separate approval):** a **staging-only Vercel deployment** soak, with an external pinger and **idle gaps longer than 2 h**, to test the request-scoped token path that carries the identified risk.
- **The authentication design is approved only if both pass.** Until then its status is **UNVERIFIED**, and fallback A (Static IPs) stays on the table.

## Procedure (prepared)
1. **T0.** Pull a fresh development token into a temporary folder. Record `iat`/`exp` only (the runner logs minutes to expiry, never the token).
2. **0–60 min.** Query every 30 s and recreate the pool every 10 min (repeated connection establishment).
3. **≈ 60 min.** Observe at least one connector background refresh (supplier call recorded).
4. **70–85 min.** Fault window: create `FAULT`. Expect supplier failures and no crash. Existing pooled connections may continue; pool recreation fails cleanly.
5. **85 min.** Remove `FAULT`. Measure time to the first successful new connection (recovery time).
6. **120–150 min.** Idle period: no queries for 30 min (a script flag to add), then resume.
7. **180 min.** Finish. The summary covers supplier calls and failures, queries and failures, error codes, pools created and unhandled rejections.
8. **Pass/fail** per the brief. Any failure means the design is marked **BLOCKED**.
