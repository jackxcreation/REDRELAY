"use strict";
// v10.8: extractCommandKeys blank/numeric-head gate, github_retire via
// sendAgentControlFrame, and embedded-credential rejection in profile
// + sponsor URLs (REDRELAY_LOOP round 010).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { extractCommandKeys, sendAgentControlFrame } = require("../src/relay");
const { sanitizeSafeUrl, sanitizeProfileMeta } = require("../src/profile-orchestrator");

const SRC_DIR = path.join(__dirname, "..", "src");
const relaySrc = fs.readFileSync(path.join(SRC_DIR, "relay.js"), "utf8");
const githubSrc = fs.readFileSync(path.join(SRC_DIR, "github-orchestrator.js"), "utf8");
const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.js"), "utf8");

// --- 1. extractCommandKeys ---------------------------------------------------

test("extractCommandKeys rejects blank and numeric command heads", () => {
  for (const bad of [[""], ["", "k"], ["   ", "k"], [123, "k"], [0, "k"], [], null, undefined, "GET", ["GET", { bad: 1 }]]) {
    assert.deepEqual(extractCommandKeys(bad), [], JSON.stringify(bad));
  }
});

test("extractCommandKeys still extracts keys for valid commands", () => {
  assert.deepEqual(extractCommandKeys(["SET", "k", "v"]), ["k"]);
  assert.deepEqual(extractCommandKeys(["MGET", "a", "b"]), ["a", "b"]);
  assert.deepEqual(extractCommandKeys(["MSET", "a", "1", "b", "2"]), ["a", "b"]);
  assert.deepEqual(extractCommandKeys(["BITOP", "AND", "dest", "a", "b"]), ["dest", "a", "b"]);
  assert.deepEqual(extractCommandKeys(["RENAME", "old", "new"]), ["old", "new"]);
  assert.deepEqual(extractCommandKeys(["PING"]), []);
  // Source contract: the shared gate, not the primitives-only check.
  assert.match(relaySrc, /function extractCommandKeys\(cmdArr\) \{[\s\S]*?if \(!isValidRedisCommandArray\(cmdArr\) \|\| cmdArr\.length < 2\) return \[\];/);
});

// --- 2. github_retire via sendAgentControlFrame ------------------------------

test("github_retire goes through sendAgentControlFrame, no raw oldRec.ws.send", () => {
  assert.match(githubSrc, /sendAgentControlFrame\s*\n?\} = require\("\.\/relay"\);/);
  assert.match(githubSrc, /sendAgentControlFrame\(oldRec, \{ type: "control", action: "github_retire" \}\);/);
  assert.doesNotMatch(githubSrc, /oldRec\.ws\.send/);
  // intentionalDisconnect is still only set inside the live-socket
  // guard, immediately before the retire frame is sent.
  const guardIdx = githubSrc.indexOf("if (oldRec && oldRec.ws && oldRec.ws.readyState === 1) {");
  const flagIdx = githubSrc.indexOf("oldRec.intentionalDisconnect = true;", guardIdx);
  const sendIdx = githubSrc.indexOf('sendAgentControlFrame(oldRec, { type: "control", action: "github_retire" });', guardIdx);
  assert.ok(guardIdx >= 0 && flagIdx > guardIdx && sendIdx > flagIdx);
});

test("sendAgentControlFrame delivers the github_retire frame with telemetry", () => {
  const rec = { ws: { readyState: 1, sent: [], send(f) { this.sent.push(f); } } };
  assert.equal(sendAgentControlFrame(rec, { type: "control", action: "github_retire" }), true);
  assert.deepEqual(rec.ws.sent, [JSON.stringify({ type: "control", action: "github_retire" })]);
  assert.equal(rec.controlFramesSent, 1);
  assert.equal(rec.controlBytesOut, Buffer.byteLength(rec.ws.sent[0], "utf8"));
});

test("no unguarded raw ws.send sites remain across central-hub/src", () => {
  // Every remaining ws.send must be one of the known guarded senders:
  // relay sendWsJsonWithTelemetry / sendAgentControlFrame, the main
  // sendToNode frame (async callback errors), or pubsub-broker
  // (readyState-checked + tokenMeta.bytesOut). admin-assets/ is a
  // browser UI bundle, not a server socket sender, and is excluded.
  const allowed = [
    /^\s*ws\.send\(respStr\);$/,                                   // relay telemetry sender
    /typeof ws\.send !== "function"/,                              // relay guard check
    /^\s*ws\.send\(frame\);$/,                                     // relay agent control sender
    /rec\.ws\.send\(encodedFrame, \(err\) => \{ if \(err\) cleanupSendErr\(\); \}\);/, // sendToNode
    /try \{ ws\.send\(frame\); if \(ws\.tokenMeta\) ws\.tokenMeta\.bytesOut/ // pubsub broker
  ];
  const files = [];
  for (const name of fs.readdirSync(SRC_DIR)) if (name.endsWith(".js")) files.push(path.join(SRC_DIR, name));
  for (const name of fs.readdirSync(path.join(SRC_DIR, "utils"))) if (name.endsWith(".js")) files.push(path.join(SRC_DIR, "utils", name));
  const offenders = [];
  let total = 0;
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!/ws\.send/.test(line)) return;
      total++;
      if (!allowed.some((re) => re.test(line))) offenders.push(path.basename(file) + ":" + (i + 1) + " " + line.trim());
    });
  }
  assert.deepEqual(offenders, []);
  assert.equal(total, 6); // 4 relay + 2 pubsub; update deliberately if a new guarded sender lands
});

// --- 3. Embedded-credential URL rejection ------------------------------------

test("sanitizeSafeUrl rejects embedded credentials, keeps valid URLs", () => {
  assert.equal(sanitizeSafeUrl("https://user:pass@example.com"), "");
  assert.equal(sanitizeSafeUrl("http://user@example.com"), "");
  assert.equal(sanitizeSafeUrl("https://user:pass@github.com/jack"), "");
  assert.equal(sanitizeSafeUrl("https://:pass@github.com/jack"), "");
  assert.equal(sanitizeSafeUrl("https://github.com/jack"), "https://github.com/jack");
  assert.equal(sanitizeSafeUrl("http://github.com/jack"), "http://github.com/jack");
  assert.equal(sanitizeSafeUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeSafeUrl(""), "");
  // End to end through profile meta sanitization.
  assert.equal(sanitizeProfileMeta({ website: "https://user:pass@github.com/jack" }, {}).website, "");
  assert.equal(sanitizeProfileMeta({ website: "https://github.com/jack" }, {}).website, "https://github.com/jack");
});

// server.js is not imported here (dotenv/express side effects); the
// sponsor cleaner is a pure top-level function, so evaluate its exact
// source in isolation and pin the route wiring by source contract.
function loadCleanSponsorHttpsUrl() {
  const m = serverSrc.match(/function cleanSponsorHttpsUrl\(raw\) \{[\s\S]*?\n\}/);
  assert.ok(m, "cleanSponsorHttpsUrl not found in server.js");
  return new Function(m[0] + "\nreturn cleanSponsorHttpsUrl;")();
}

test("sponsor cleanHttps rejects embedded credentials, keeps valid https URLs", () => {
  const cleanHttps = loadCleanSponsorHttpsUrl();
  assert.equal(cleanHttps("https://user:pass@example.com"), "");
  assert.equal(cleanHttps("http://user@example.com"), "");
  assert.equal(cleanHttps("https://user:pass@github.com/jack"), "");
  assert.equal(cleanHttps("https://user@github.com/sponsors/jack"), "");
  assert.equal(cleanHttps("https://github.com/jack"), "https://github.com/jack");
  assert.equal(cleanHttps("http://github.com/jack"), ""); // sponsor URLs stay https-only
  assert.equal(cleanHttps(""), "");
  // Route wiring + export contract.
  assert.match(serverSrc, /const cleanHttps = cleanSponsorHttpsUrl;/);
  assert.match(serverSrc, /cleanSponsorHttpsUrl \};/);
  assert.match(serverSrc, /if \(u\.username \|\| u\.password\) return "";/);
});

test("internal URL parsers already mask or drop credentials", () => {
  const tokensSrc = fs.readFileSync(path.join(SRC_DIR, "tokens-orchestrator.js"), "utf8");
  const userStorageSrc = fs.readFileSync(path.join(SRC_DIR, "user-storage.js"), "utf8");
  const dbLoggerSrc = fs.readFileSync(path.join(SRC_DIR, "db-logger.js"), "utf8");
  // tokens: redrelay:// token is the username by design; only the
  // masked hint/URI ever leave parseRedRelayUriSafe.
  assert.match(tokensSrc, /tokenHint: maskSecretHint\(token\)/);
  assert.match(tokensSrc, /maskedUri: maskConnectionUri\(clean\)/);
  // user-storage: hint is protocol//host/db only, credentials stripped.
  assert.match(userStorageSrc, /return u\.protocol \+ "\/\/" \+ u\.host \+ "\/" \+ dbName;/);
  // db-logger: only the host is taken from baseUrl.
  assert.match(dbLoggerSrc, /host = new URL\(baseUrl \|\| "https:\/\/redrelay\.onrender\.com"\)\.host;/);
});
