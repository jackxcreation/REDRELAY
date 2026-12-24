"use strict";
// v10.1: deterministic GitHub runner selection + idempotent status
// auto-attach + stale workflow run hygiene (REDRELAY_LOOP round 003).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  selectBestLiveGithubRunner,
  shouldHubFenceDisconnectedPrevRunner
} = require("../src/github-orchestrator");

const orchSrc = fs.readFileSync(path.join(__dirname, "..", "src", "github-orchestrator.js"), "utf8");

const live = (nodeId, connectedAt, lastHeartbeatAt) => ({
  nodeId,
  ownerId: "owner1",
  connectedAt,
  lastHeartbeatAt,
  ws: { readyState: 1 }
});

test("selectBestLiveGithubRunner picks newest by connectedAt even if older is later in Map order", () => {
  const newest = live("nd_ghr_new", "2026-12-23T12:00:00.000Z", "2026-12-23T12:05:00.000Z");
  const older = live("nd_ghr_old", "2026-12-23T11:00:00.000Z", "2026-12-23T12:06:00.000Z");
  assert.equal(selectBestLiveGithubRunner([newest, older], null), newest);
  assert.equal(selectBestLiveGithubRunner([older, newest], null), newest);
});

test("selectBestLiveGithubRunner skips revoked / retiredByBlueGreen / writeFenced docs", () => {
  const good = live("nd_ghr_good", "2026-12-23T11:00:00.000Z", "2026-12-23T11:05:00.000Z");
  const revoked = live("nd_ghr_rev", "2026-12-23T12:00:00.000Z", "2026-12-23T12:05:00.000Z");
  const retired = live("nd_ghr_ret", "2026-12-23T12:10:00.000Z", "2026-12-23T12:15:00.000Z");
  const fenced = live("nd_ghr_fen", "2026-12-23T12:20:00.000Z", "2026-12-23T12:25:00.000Z");
  const docs = new Map([
    ["nd_ghr_rev", { nodeId: "nd_ghr_rev", revoked: true }],
    ["nd_ghr_ret", { nodeId: "nd_ghr_ret", cloudMeta: { retiredByBlueGreen: true } }],
    ["nd_ghr_fen", { nodeId: "nd_ghr_fen", failover: { writeFenced: true } }]
  ]);
  assert.equal(selectBestLiveGithubRunner([good, revoked, retired, fenced], docs), good);
  // plain-object doc map works too
  assert.equal(
    selectBestLiveGithubRunner([good, revoked], { nd_ghr_rev: { revoked: true } }),
    good
  );
  // all ineligible -> null (never attach a fenced/revoked runner)
  assert.equal(selectBestLiveGithubRunner([revoked, fenced], docs), null);
});

test("selectBestLiveGithubRunner handles missing/invalid timestamps and closed sockets", () => {
  const noTs = live("nd_ghr_a", undefined, undefined);
  const badTs = live("nd_ghr_b", "not-a-date", "also-bad");
  const heartbeatOnly = live("nd_ghr_c", "garbage", "2026-12-23T12:00:00.000Z");
  const closed = live("nd_ghr_d", "2026-12-23T13:00:00.000Z", "2026-12-23T13:05:00.000Z");
  closed.ws = { readyState: 3 };
  const noWs = { nodeId: "nd_ghr_e", connectedAt: "2026-12-23T14:00:00.000Z" };
  assert.equal(selectBestLiveGithubRunner([noTs, badTs, heartbeatOnly, closed, noWs], null), heartbeatOnly);
  assert.equal(selectBestLiveGithubRunner([], null), null);
  assert.equal(selectBestLiveGithubRunner(null, null), null);
  assert.equal(selectBestLiveGithubRunner([closed], null), null);
});

test("selectBestLiveGithubRunner tie-breaks by heartbeat, then Map order", () => {
  const a = live("nd_ghr_a", "2026-12-23T12:00:00.000Z", "2026-12-23T12:01:00.000Z");
  const b = live("nd_ghr_b", "2026-12-23T12:00:00.000Z", "2026-12-23T12:02:00.000Z");
  assert.equal(selectBestLiveGithubRunner([a, b], null), b);
  assert.equal(selectBestLiveGithubRunner([b, a], null), b);
  const c = live("nd_ghr_c", "2026-12-23T12:00:00.000Z", "2026-12-23T12:02:00.000Z");
  // exact tie: later Map entry wins (previous last-in-Map behaviour)
  assert.equal(selectBestLiveGithubRunner([b, c], null), c);
});

test("v98 hub-fence strictness stays intact", () => {
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: false, prevConnected: false, prevIsolated: false }), true);
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: true, prevConnected: false, prevIsolated: false }), false);
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: false, prevConnected: true, prevIsolated: false }), false);
});

function sliceBetween(startMarker, endMarker) {
  const start = orchSrc.indexOf(startMarker);
  assert.notEqual(start, -1, "missing marker: " + startMarker);
  const end = orchSrc.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, "missing end marker: " + endMarker);
  return orchSrc.slice(start, end);
}

test("GET /api/github/status auto-attaches idempotently and never launches/rotates", () => {
  const statusRoute = sliceBetween('app.get("/api/github/status"', 'app.get("/api/auth/github/start"');
  assert.match(statusRoute, /await autoAttachLiveGithubRunnerIfNeeded\(req\.user\._id\)\.catch\(\(\) => \{\}\);/);
  assert.doesNotMatch(statusRoute, /dispatchGithubRunnerForUser/);
  assert.doesNotMatch(statusRoute, /pendingBlueGreenRotations\.set/);
  // additive metadata, existing schema keys preserved
  assert.match(statusRoute, /runnerAttached,/);
  assert.match(statusRoute, /canonicalOnline: runnerAttached,/);
  assert.match(statusRoute, /canonicalStatus:/);
  assert.match(statusRoute, /oauthConfigured,/);
});

test("autoAttach guards handover re-entry, batch-looks-up docs, selects deterministically", () => {
  const autoAttach = sliceBetween(
    "async function autoAttachLiveGithubRunnerIfNeeded(ownerId)",
    "async function onGithubNodeOnline(record)"
  );
  assert.match(autoAttach, /ghHandoverInProgress\.has\(existingLive\.nodeId\)/);
  assert.match(autoAttach, /ghHandoverInProgress\.has\(rec\.nodeId\)/);
  assert.match(autoAttach, /Node\.find\(\{\s*ownerId,\s*nodeId: \{ \$in: liveRunners\.map/);
  assert.match(autoAttach, /selectBestLiveGithubRunner\(liveRunners, nodeDocsById\)/);
  assert.doesNotMatch(autoAttach, /liveRunners\[liveRunners\.length - 1\]/);
  assert.doesNotMatch(autoAttach, /dispatchGithubRunnerForUser/);
});

test("no blind last-in-Map runner selection remains anywhere", () => {
  assert.doesNotMatch(orchSrc, /liveRunners\[liveRunners\.length - 1\]/);
});

test("stale workflow run hygiene ends only dead concrete-runner docs", () => {
  const onOnline = sliceBetween(
    "async function onGithubNodeOnline(record)",
    "async function handleGithubRunnerOffline"
  );
  assert.match(onOnline, /v10\.1 stale workflow run hygiene/);
  assert.match(onOnline, /runnerNodeId: \{ \$regex: \/\^nd_ghr_\/, \$nin: liveRunnerIds\.concat\(record\.nodeId\) \}/);
  assert.match(onOnline, /status: \{ \$in: \["active", "running", "dispatching"\] \}/);
  // duplicate live runners: run docs retired only outside rotation/emergency
  assert.match(onOnline, /if \(!rot && !emerg\) \{/);
  assert.match(onOnline, /duplicateLiveIds/);
});
