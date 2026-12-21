"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { isSuperAdminUser, isGlobalIpBanned } = require("../src/admin-vault-orchestrator");
const { isSupportAdmin } = require("../src/support-orchestrator");
const {
  normalizeGithubWorkflowState,
  resolveNodeStatus,
  recordRedisProbeResult,
  _clearCachesForTest
} = require("../src/node-status-resolver");
const { evaluateAdminCommandPolicy, validateConfigPatch } = require("../src/admin-command-policy");

const SRC_DIR = path.join(__dirname, "..", "src");

test("v9.0 Phase 2.1: Founder Super Admin allowlist is strictly separated from role:admin & suspended accounts", () => {
  const prevUsers = process.env.SUPER_ADMIN_USERNAMES;
  const prevEmails = process.env.SUPER_ADMIN_EMAILS;
  process.env.SUPER_ADMIN_USERNAMES = "jack09";
  process.env.SUPER_ADMIN_EMAILS = "founder@redrelay.test";
  try {
    // Allowlisted founder with normal user role -> ALLOWED
    assert.equal(isSuperAdminUser({ username: "jack09", role: "user", suspended: false }), true);
    assert.equal(isSuperAdminUser({ username: "other", email: "founder@redrelay.test", role: "user", suspended: false }), true);
    // Non-allowlisted user promoted to role:admin -> DENIED Founder Vault
    assert.equal(isSuperAdminUser({ username: "support_staff", email: "staff@redrelay.test", role: "admin", suspended: false }), false);
    // Support admin allows non-suspended role:admin, denies suspended admin
    assert.equal(isSupportAdmin({ username: "support_staff", role: "admin", suspended: false }), true);
    assert.equal(isSupportAdmin({ username: "support_staff", role: "admin", suspended: true }), false);
    // Suspended founder -> DENIED
    assert.equal(isSuperAdminUser({ username: "jack09", role: "admin", suspended: true }), false);
    assert.equal(isGlobalIpBanned("127.0.0.1"), false);
  } finally {
    if (prevUsers === undefined) delete process.env.SUPER_ADMIN_USERNAMES; else process.env.SUPER_ADMIN_USERNAMES = prevUsers;
    if (prevEmails === undefined) delete process.env.SUPER_ADMIN_EMAILS; else process.env.SUPER_ADMIN_EMAILS = prevEmails;
  }
});

test("v9.0 Phase 3: resolveNodeStatus cleanly separates GitHub workflow state, agent WS heartbeat freshness & Redis health", () => {
  _clearCachesForTest();
  const baseNode = {
    nodeId: "nd_gh_v90_1",
    ownerId: "owner_v90_1",
    runtimeType: "github",
    agentVersion: "3.2.2",
    lastSeenAt: new Date(Date.now() - 10 * 60 * 1000),
    lastRedisSummary: { totalKeys: 42, usedMemoryBytes: 102400 }
  };

  // Running GitHub workflow MUST NOT mark agent connected or Redis healthy when WS is disconnected
  const st = resolveNodeStatus(baseNode, "owner_v90_1", {
    latestWorkflowRun: { workflowRunId: "wfr_1", githubRunId: "9911", status: "running", lastKeysCount: 42 }
  });
  assert.equal(st.githubWorkflowState.state, "running");
  assert.equal(st.runtimeConnectionState.state, "disconnected");
  assert.equal(st.redisHealth.state, "unknown");
  assert.equal(st.redisHealth.source, "cached");
  assert.equal(st.isStale, true);

  // Failed Redis probe marks redisHealth unhealthy explicitly
  recordRedisProbeResult("nd_gh_v90_1", { ok: false, latencyMs: 95, error: "LOADING Redis is loading the dataset" });
  const stFail = resolveNodeStatus(baseNode, "owner_v90_1", {});
  assert.equal(stFail.redisHealth.state, "unhealthy");
  assert.equal(stFail.redisHealth.pingOk, false);

  // Workflow state normalization covers all documented states
  assert.equal(normalizeGithubWorkflowState({ status: "dispatched" }).state, "dispatched");
  assert.equal(normalizeGithubWorkflowState({ status: "queued" }).state, "queued");
  assert.equal(normalizeGithubWorkflowState({ status: "ended", conclusion: "success" }).state, "completed_success");
  assert.equal(normalizeGithubWorkflowState({ status: "ended", conclusion: "cancelled" }).state, "cancelled");
  assert.equal(normalizeGithubWorkflowState({ status: "timed_out" }).state, "timed_out");
  assert.equal(normalizeGithubWorkflowState({ status: "expired" }).state, "expired");
  assert.equal(normalizeGithubWorkflowState(null).state, "unknown");
});

test("v9.0 Phase 7: Server-side Admin Command Policy categorizes, enforces confirmation & blocks unsafe commands", () => {
  assert.equal(evaluateAdminCommandPolicy(["PING"]).category, "read_only_safe");
  assert.equal(evaluateAdminCommandPolicy(["PING"]).allowed, true);
  assert.equal(evaluateAdminCommandPolicy(["SET", "k", "v", "EX", "60"]).category, "controlled_mutation");
  assert.equal(evaluateAdminCommandPolicy(["SET", "k", "v", "EX", "60"]).allowed, true);

  const delBlocked = evaluateAdminCommandPolicy(["DEL", "stuck:key"]);
  assert.equal(delBlocked.allowed, false);
  assert.equal(delBlocked.category, "restricted_destructive");
  assert.equal(evaluateAdminCommandPolicy(["DEL", "stuck:key"], { confirmDestructive: true }).allowed, true);

  assert.equal(evaluateAdminCommandPolicy(["FLUSHDB"], { confirmDestructive: true }).allowed, false);
  assert.equal(evaluateAdminCommandPolicy(["FLUSHDB"], { confirmDestructive: true, confirmPhrase: "FLUSHDB" }).allowed, true);

  for (const bad of [["FLUSHALL"], ["CONFIG", "GET", "*"], ["EVAL", "return 1", "0"], ["SHUTDOWN"], ["KEYS", "*"], ["LRANGE", "q", "0", "-1"]]) {
    const res = evaluateAdminCommandPolicy(bad);
    assert.equal(res.allowed, false, "Must block: " + bad.join(" "));
  }

  assert.equal(validateConfigPatch({ maxmemory: "512mb", policy: "noeviction" }).ok, true);
  assert.equal(validateConfigPatch({ maxmemory: "bad!" }).ok, false);
  assert.equal(validateConfigPatch({ policy: "nope" }).ok, false);
});

test("v9.0 Phase 3.4, 4, 5 & 9: Canonical schemas, SSE live stream, attachment exclusion & strict CSP invariants", () => {
  const orchSrc = fs.readFileSync(path.join(SRC_DIR, "admin-vault-orchestrator.js"), "utf8");
  const uiJs = fs.readFileSync(path.join(SRC_DIR, "admin-assets", "vault-ui.js"), "utf8");
  const uiCss = fs.readFileSync(path.join(SRC_DIR, "admin-assets", "vault-ui.css"), "utf8");

  assert.equal(orchSrc.includes("-attachments.dataBase64"), false, "Must exclude canonical -attachments.data");
  assert.ok(orchSrc.includes('"-attachments.data"'), "Must project -attachments.data on ticket queries");
  assert.equal(orchSrc.includes("t.replies.push"), false, "Must persist replies in canonical t.messages");
  assert.ok(orchSrc.includes('"/api/_sys/v/stream"'), "Must expose authenticated admin SSE stream");
  assert.ok(orchSrc.includes('"/api/_sys/v/tickets/:ticketId/attachments/:attId"'), "Must expose Vault attachment route");
  assert.ok(orchSrc.includes('"/api/_sys/v/users/:userId/diagnostic-report"'), "Must expose redacted diagnostic report route");
  assert.ok(orchSrc.includes('"/api/_sys/v/vault-sessions/:sessionId/revoke"'), "Must expose individual vault session revoke");

  assert.equal(uiJs.includes("g.workflowId") || uiJs.includes("g.keysCount"), false, "UI must use canonical workflowRunId/githubRunId/lastKeysCount");
  assert.equal(uiJs.includes("t.replies"), false, "UI must use canonical t.messages");
  assert.ok(uiJs.includes("AbortController") && uiJs.includes("EventSource"), "UI must implement request cancellation & SSE live sync");
  assert.equal(/https?:\/\//i.test(uiCss), false, "Admin CSS must not load external CDNs");
  assert.match(uiCss, /prefers-reduced-motion/);
  assert.ok(uiCss.includes("min-height: 0"), "Admin CSS must enforce min-height: 0 on flex scroll layouts");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(uiJs), false, "Admin JS must not use native dialogs");
  assert.equal(/on(click|change|input|submit)=/i.test(uiJs), false, "Admin JS must not inject inline handlers");
});
