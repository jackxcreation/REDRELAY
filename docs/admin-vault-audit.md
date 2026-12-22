# RedRelay Admin Vault — Production Hardening Audit Report

**Audit Date:** December 21, 2026  
**Audited Scope:** `central-hub/src/admin-vault-orchestrator.js`, `central-hub/src/admin-assets/vault-ui.js`, `central-hub/src/admin-assets/vault-ui.css`, `central-hub/src/support-orchestrator.js`, `central-hub/src/models.js`, `central-hub/src/relay.js`, `central-hub/src/github-orchestrator.js`, `central-hub/src/server.js`, `central-hub/tests/v80-stealth-admin-vault.test.js`  
**Target Branch:** `feature/admin-production-hardening`

---

## 1. Frontend Sections Inventory & Backend Route Map

| # | Vault UI Section | Frontend Renderer (`vault-ui.js`) | Backend Route(s) (`admin-vault-orchestrator.js`) | Audit Status (Pre-Hardening) |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Executive Overview | `renderOverview` | `GET /api/_sys/v/overview`, `POST /api/_sys/v/ops/action`, `POST /api/_sys/v/security/clear-limits`, `POST /api/_sys/v/vault-config`, `POST /api/_sys/v/guard/run`, `POST /api/_sys/v/digest/send` | **Defect:** Manual refresh only; conflates WS open with online Redis; no SSE live sync |
| 2 | Users & Support Studio | `renderUsers`, `renderUserWorkspace` | `GET /api/_sys/v/users`, `GET /api/_sys/v/users/:userId`, `POST /api/_sys/v/users/:userId/action`, `POST /api/_sys/v/users/:userId/send-alert` | **Critical Defect:** `set_role` to `admin` grants full Founder Vault access; missing tabs F (GitHub), I (Storage/Backups), J (Redacted Diagnostic Report); unpaginated user list |
| 3 | Global Fleet & Workbench | `renderNodes`, `renderNodeWorkbench` | `GET /api/_sys/v/nodes`, `POST /api/_sys/v/nodes/:nodeId/action`, `POST /api/_sys/v/nodes/:nodeId/cli`, `POST /api/_sys/v/nodes/:nodeId/keys/{scan,get,set,delete}` | **Critical Defect:** Arbitrary CLI execution without server-side command policy; no separation of GitHub workflow state vs agent WS vs Redis health; no heartbeat freshness threshold; no key edit diff/audit |
| 4 | Live Sessions & WS | `renderConnections` | `GET /api/_sys/v/connections`, `POST /api/_sys/v/ws-clients/kick`, `POST /api/_sys/v/sessions/:sessionId/revoke` | **Defect:** Unpaginated sessions; missing `role`/`tokenPrefix` details; no live SSE updates |
| 5 | Tokens & IP Firewall | `renderTokensAndSecurity` | `GET /api/_sys/v/tokens`, `POST /api/_sys/v/tokens/:tokenId/action`, `GET /api/_sys/v/security`, `POST/DELETE /api/_sys/v/security/ip-ban`, `POST /api/_sys/v/security/clear-limits` | **Defect:** Unpaginated tokens; no search input in UI even though backend supports `?q=` |
| 6 | Bridges, GH & DLQ | `renderOps` | `GET /api/_sys/v/ops`, `POST /api/_sys/v/ops/action` | **Critical Defect:** Frontend reads non-existent `g.workflowId` and `g.keysCount` instead of canonical `g.workflowRunId`, `g.githubRunId`, `g.lastKeysCount`; no manual GitHub reconcile trigger |
| 7 | Support & Sponsor | `renderInbox` | `GET /api/_sys/v/tickets`, `POST /api/_sys/v/tickets/:ticketId/reply`, `DELETE /api/_sys/v/tickets/:ticketId`, `GET /api/_sys/v/tips`, `POST /api/_sys/v/tips/:tipId/status`, `DELETE /api/_sys/v/tips/:tipId` | **Critical Defect:** Replies push to non-existent `t.replies` instead of schema `t.messages`; `.select("-attachments.dataBase64")` leaks binary `attachments.data` Buffers; no full conversation view or authenticated attachment endpoint; `a href="/api/admin/sponsor/tips/export.csv"` relies on separate non-Vault route |
| 8 | Audit, Errors & Alerts | `renderLogs` | `GET /api/_sys/v/logs`, `POST /api/_sys/v/logs/resolve-errors`, `POST /api/_sys/v/alerts/:alertId/resolve` | **Defect:** No search/category/pagination UI despite backend `?q=`; raw error stacks exposed in response without gating |
| 9 | Broadcast & Policy | `renderPlatform` | `GET /api/_sys/v/platform`, `POST /api/_sys/v/platform` | **Defect:** Missing `maxNodesPerUser`, `maxTokensPerUser`, `requireEmailVerification` controls in UI even though backend persists them |
| 10 | Vault Security & DB | `renderVaultConfig` | `GET /api/_sys/v/vault-config`, `POST /api/_sys/v/vault-config` | **Defect:** No individual Vault session revocation endpoint/button; MFA not strictly mandatory in `NODE_ENV=production` |

### Unused Backend Endpoints Found
* `GET /api/_sys/v/guard/status` (`admin-vault-orchestrator.js:1626`) — exists on backend, never called by `vault-ui.js`.
* `GET /api/_sys/v/tokens?q=...` — backend supports search query `q`, frontend never sends it.
* `GET /api/_sys/v/logs?q=...` — backend supports search query `q`, frontend never sends it.

### Duplicated / Conflicting Implementations Found
* **Duplicated GitHub Reconciler:** `reconcileGithubWorkflowRunsForOwner` (`github-orchestrator.js:2213`) and `reconcileGithubWorkflowRunsOnce` (`github-orchestrator.js:2279`) duplicate logic and have drifted (`reconcileGithubWorkflowRunsOnce` omits `conclusion` on line 2329).
* **Conflicting Ticket Reply Implementation:** `support-orchestrator.js` writes to canonical `SupportTicket.messages[]` and excludes `-attachments.data`; `admin-vault-orchestrator.js` wrote to non-existent `t.replies[]` and excluded non-existent `-attachments.dataBase64`.
* **Conflicting Admin Auth Checks:** `isSuperAdminUser` (`admin-vault-orchestrator.js:110`) and `isSupportAdmin` (`support-orchestrator.js:44`) both blindly trust `userDoc.role === "admin"`, collapsing Support Admin and Founder Super Admin into one privilege tier.

---

## 2. Prioritized Findings Register (P0–P3)

### P0-1: Privilege Escalation — `role: "admin"` Grants Founder Super Admin Vault Eligibility
* **File / Function:** `central-hub/src/admin-vault-orchestrator.js` → `isSuperAdminUser(userDoc)` (line 110), `POST /api/_sys/v/users/:userId/action` (`set_role`, line 838)
* **Root Cause:** Line 112 returns `true` whenever `userDoc.role === "admin"`. Any user promoted via `set_role` (or DB role update) bypasses the server-side founder allowlist and becomes eligible to knock/unlock the Founder Super Admin Vault. Additionally, `isSupportAdmin` (`support-orchestrator.js:44`) does not reject `userDoc.suspended === true`, and `set_role`/`suspend`/`delete_user` only guard `isSelf` rather than protecting all allowlisted founders.
* **Reproduction:** Promote a non-allowlisted user via `POST /api/_sys/v/users/:id/action { action: "set_role", role: "admin" }`, log in as that user, and call `POST /api/_sys/v/knock` → returns `200` with `challengeId` instead of stealth `404`.
* **Proposed Fix:** Restrict `isSuperAdminUser` strictly to explicit server-side environment allowlists (`SUPER_ADMIN_USERNAMES`, `SUPER_ADMIN_EMAILS`, `FOUNDER_USERNAME`). Never grant Founder Vault eligibility from `user.role === "admin"`. Reject suspended users in both `isSuperAdminUser` and `isSupportAdmin`. Block suspending, demoting, or deleting any allowlisted founder account.
* **Required Regression Tests:** Allowlisted founder with `role: "user"` passes; non-allowlisted user with `role: "admin"` denied; suspended founder denied; suspended support admin denied; role promotion cannot grant founder eligibility; founder account cannot be demoted/deleted.

### P0-2: Support Ticket Admin Replies Silently Dropped & Binary Attachments Leaked in List Query
* **File / Function:** `central-hub/src/admin-vault-orchestrator.js` → `GET /api/_sys/v/tickets` (line 1412) & `POST /api/_sys/v/tickets/:ticketId/reply` (line 1421); `central-hub/src/models.js` → `SupportTicketSchema` (line 495)
* **Root Cause:** `SupportTicketSchema` stores conversation items in `messages[]` and binary attachment buffers in `attachments.data`. Admin Vault queried `.select("-attachments.dataBase64")` (failing to exclude binary `Buffer` blobs on list calls) and pushed replies to `t.replies.push(...)` (stripped by Mongoose strict mode on `t.save()`, so replies disappeared and never showed in the user's conversation; `unreadByUser` and `unreadByAdmin` were never updated).
* **Reproduction:** Reply to a ticket from Admin Vault Tab 7, then inspect the ticket as the user in `/console?tab=support` — the reply is completely absent.
* **Proposed Fix:** Reuse `SupportTicket` canonical schema: `.select("-attachments.data")` on list/detail queries, persist replies into `t.messages.push(...)`, maintain `unreadByUser`/`unreadByAdmin`/`lastActivityAt`, expose `GET /api/_sys/v/tickets/:ticketId` and authenticated `GET /api/_sys/v/tickets/:ticketId/attachments/:attId` with `nosniff`, and report separate `{ hub, telegram, email }` delivery results.
* **Required Regression Tests:** Binary `attachments.data` excluded from ticket list & detail; admin reply persists in `messages[]` visible to user; unread flags toggle accurately; unauthorized attachment access rejected.

### P0-3: Unchecked Arbitrary Redis CLI Execution & Missing Command Policy in Admin Workbench
* **File / Function:** `central-hub/src/admin-vault-orchestrator.js` → `POST /api/_sys/v/nodes/:nodeId/cli` (line 1012)
* **Root Cause:** Tokenized user input is sent straight to `sendToNode` with `role: "admin"` with zero server-side command allowlist/denylist, zero blocking of `FLUSHALL`/`CONFIG`/`EVAL`/`SHUTDOWN`/`KEYS *`, and zero destructive confirmation enforcement.
* **Reproduction:** Open Workbench CLI and submit `FLUSHALL` or `CONFIG SET ...` — forwarded directly with admin privileges.
* **Proposed Fix:** Introduce `central-hub/src/admin-command-policy.js` implementing 4 explicit categories (`read_only_safe`, `controlled_mutation`, `restricted_destructive`, `unsupported_blocked`), blocking unsupported/dangerous commands server-side, preferring `SCAN` over `KEYS`, and requiring explicit confirmation + audit records for destructive mutations.
* **Required Regression Tests:** Unit tests verifying all 4 command policy categories, rejection of `FLUSHALL`/`EVAL`/`CONFIG`/`SHUTDOWN`/`KEYS *`, and confirmation enforcement on `DEL`/`FLUSHDB`.

### P0-4: Production Vault MFA Can Be Bypassed When `ADMIN_REQUIRE_2FA` Is Unset
* **File / Function:** `central-hub/src/admin-vault-orchestrator.js` → `POST /api/_sys/v/knock` (line 355) & `POST /api/_sys/v/unlock` (line 485)
* **Root Cause:** `otpRequired` only activates if `ADMIN_REQUIRE_2FA=true` OR `vCfg.require2fa` is toggled AND `otpAvailable` is true. In `NODE_ENV=production`, a misconfigured bridge or unset env var silently downgrades Vault unlock to password+passphrase without MFA. Also privileged state-changing Vault operations lack a per-admin operation rate limiter.
* **Proposed Fix:** Enforce mandatory MFA in `NODE_ENV=production` (fail closed with `503` if no OTP delivery channel is configured unless explicitly in non-production). Add per-admin privileged operation rate limiting (`hitRateLimit`) on state-changing `/api/_sys/v/*` mutations, plus individual Vault session revocation (`POST /api/_sys/v/vault-sessions/:id/revoke`).
* **Required Regression Tests:** Production unlock without OTP rejected; expired/revoked Vault session returns stealth 404; missing/invalid CSRF nonce rejected with 403.

### P1-1: No Single Source of Truth for Node Status (GitHub Workflow vs Agent WS vs Redis Health Conflated)
* **File / Function:** `central-hub/src/admin-vault-orchestrator.js` → `resolveLiveNodeRecord` (line 30), `/overview`, `/nodes`, `/users/:userId`
* **Root Cause:** Status is collapsed into a single boolean `online` based solely on `live.ws.readyState === 1`. It does not check heartbeat freshness (`heartbeatAgeMs`), does not separate GitHub Actions workflow state from agent WebSocket connectivity or Redis `PING` health, and does not indicate whether displayed memory/keys are live, cached, or unavailable.
* **Proposed Fix:** Implement `central-hub/src/node-status-resolver.js` exporting `resolveNodeStatus(nodeDoc, ownerId, ctx)` returning independently sourced `runtimeConnectionState`, `githubWorkflowState`, `redisHealth`, `heartbeatAt`, `heartbeatAgeMs`, `effectiveNodeId`, `failoverTarget`, `lastSuccessfulProbeAt`, `statusSource`, `observedAt`, and `isStale`.
* **Required Regression Tests:** Running GitHub workflow with disconnected WS yields `githubWorkflowState.state === "running"` and `runtimeConnectionState.state === "disconnected"`; open WS with stale heartbeat (>threshold) yields `stale`; failed Redis probe yields `redisHealth.state === "unhealthy"` even if WS is open.

### P1-2: GitHub Workflow Reconciliation Misses State Transitions, Drops Older Runs & Doesn't Persist Sync Metadata
* **File / Function:** `central-hub/src/github-orchestrator.js` → `reconcileGithubWorkflowRunsForOwner` (line 2213) & `reconcileGithubWorkflowRunsOnce` (line 2279)
* **Root Cause:**
  1. Transitions to `queued` and `running` (`in_progress`) omit `lr.status === "dispatched"` and `"created"`, leaving dispatched runs permanently stuck.
  2. Only queries `per_page=15` / `per_page=20` runs; if a persisted `githubRunId` falls past the first page, it is never reconciled via exact run-ID lookup (`GET /repos/:owner/:repo/actions/runs/:run_id`).
  3. Overdue runs past `plannedEndsAt` stay open indefinitely.
  4. Never records `lastSyncAt`, `lastSyncError`, or `rateLimitRemaining`/`rateLimitResetAt`.
  5. `reconcileGithubWorkflowRunsOnce` duplicates code and omits `conclusion`.
* **Proposed Fix:** Unify both functions into a single authoritative reconciler supporting all schema states, exact `githubRunId` lookup fallback, overdue/stalled expiration, `Retry-After` + `x-ratelimit-*` persistence, and graceful `unknown`/`stale` reporting on API failure.
* **Required Regression Tests:** State transitions `dispatched -> queued -> running -> completed (success/failure/cancelled/timed_out)`; exact run-ID lookup when absent from page 1; rate-limit 429/403 backoff handling; overdue run expiration.

### P1-3: Schema Drift in Ops Tab (`workflowId` / `keysCount` vs `workflowRunId` / `githubRunId` / `lastKeysCount`)
* **File / Function:** `central-hub/src/admin-assets/vault-ui.js` → `renderOps` (line 813)
* **Root Cause:** Frontend references `g.workflowId` and `g.keysCount`, neither of which exists on `GithubWorkflowRunSchema` (canonical fields are `workflowRunId`, `githubRunId`, `lastKeysCount`).
* **Proposed Fix:** Normalize backend `/api/_sys/v/ops` and `/api/_sys/v/users/:userId` responses to canonical fields (`workflowRunId`, `githubRunId`, `lastKeysCount`, `status`, `conclusion`, `runUrl`, `errorMessage`) and update frontend + contract tests.
* **Required Regression Tests:** API contract test asserting canonical field presence and zero references to drifted names in `vault-ui.js`.

### P2-1: No Real-Time Admin Synchronization & Race Conditions on Rapid Tab Switching
* **File / Function:** `central-hub/src/admin-assets/vault-ui.js` → `loadActiveTab` (line 201), `renderShell` (line 135)
* **Root Cause:** Every view requires manual `Refresh`. Switching tabs quickly fires overlapping `vApi()` calls without `AbortController` or request sequence IDs, allowing an older slow response to overwrite a newly selected tab's DOM. Every re-render rebuilds the full container DOM and attaches fresh per-button event listeners.
* **Proposed Fix:** Add authenticated SSE stream `GET /api/_sys/v/stream` with polling fallback, hidden-tab pause, reconnect snapshot refresh, `AbortController` + monotonic `renderSeq` gating, delegated event handling, debounced search, and last-synced/stale UI badge.

### P2-2: Missing Server-Side Pagination, Audit Metadata Completeness & Stack-Trace Protection
* **File / Function:** `central-hub/src/admin-vault-orchestrator.js` → `/users`, `/tokens`, `/tickets`, `/logs`, `recordAuditLog` calls
* **Root Cause:** Lists use hardcoded `.limit(150)` without pagination cursors/pages; several privileged mutations (`toggle_maintenance`, `kill_clients`, `broadcast`, `toggle_2fa`, `db_cleanup`, `resolve_alerts`, `pause/resume token`) skip structured `AuditLog` entries or before/after snapshots; `GET /api/_sys/v/logs?kind=errors` returns raw `stack` strings unconditionally.
* **Proposed Fix:** Add `page` & `limit` pagination metadata across Users, Tokens, Tickets, and Logs; write structured `AuditLog` entries with `{ before, after, success, errorCategory }` (redacting secrets) on every privileged mutation; strip raw error stack traces by default.

### P3-1: Responsive Layout, Scroll Discipline & Accessibility Gaps
* **File / Function:** `central-hub/src/admin-assets/vault-ui.css` & `vault-ui.js`
* **Root Cause:** Missing `min-height: 0` on `.rr-adm-main` flex child and `.rr-adm-body`; nested table max-height scrolling collides with outer body scroll; mobile (`360px`–`768px`) horizontal rail wastes vertical space instead of collapsible drawer; dialogs lack Escape-key close and focus restoration; missing `:focus-visible` outlines.
* **Proposed Fix:** Rebuild `vault-ui.css` and `vault-ui.js` shell with proper `min-height: 0` / `min-width: 0`, single scroll area, collapsible mobile nav drawer, Escape-key + focus-managed dialogs, `:focus-visible` styling, and loading/empty/error states.


