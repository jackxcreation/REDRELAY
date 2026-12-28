"use strict";
// v10.5: relay telemetry/timeout, gateway primitive validation and support
// attachment serving defense-in-depth (REDRELAY_LOOP round 007).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { clampGatewayTimeoutMs, areAllArgsPrimitives } = require("../src/relay");
const {
  sanitizeAttachmentFilename,
  resolveAttachmentServeHeaders
} = require("../src/support-orchestrator");

const serverSrc = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
const relaySrc = fs.readFileSync(path.join(__dirname, "..", "src", "relay.js"), "utf8");
const supportSrc = fs.readFileSync(path.join(__dirname, "..", "src", "support-orchestrator.js"), "utf8");

// --- 1. sendToNode timeout clamp -------------------------------------------

test("sendToNode timeout bounds keep legitimate internal timeouts exact", () => {
  for (const exact of [200, 5000, 8000, 30000, 60000, 120000]) {
    assert.equal(clampGatewayTimeoutMs(exact, 5000, 200, 120000), exact);
  }
});

test("sendToNode timeout clamp never yields NaN/1ms for bad input", () => {
  for (const bad of [NaN, "abc", "", " ", null, undefined, true, false, {}, [], Infinity, -1, 0, -5000]) {
    const out = clampGatewayTimeoutMs(bad, 5000, 200, 120000);
    assert.equal(out, 5000, JSON.stringify(bad) + " must fall back to 5000");
    assert.equal(Number.isFinite(out), true);
  }
  assert.equal(clampGatewayTimeoutMs(50, 5000, 200, 120000), 200);
  assert.equal(clampGatewayTimeoutMs(999999, 5000, 200, 120000), 120000);
});

test("sendToNode uses the clamp, not Number(timeoutMs || 5000)", () => {
  assert.match(relaySrc, /const effectiveTimeout = clampGatewayTimeoutMs\(timeoutMs, (?:5000|defaultCmdTimeout), 200, 120000\);/);
  assert.doesNotMatch(relaySrc, /Number\(timeoutMs \|\| 5000\)/);
});

// --- 2. Uniform meta.bytesOut via sendClientFrame --------------------------

function clientWssSlice() {
  const start = relaySrc.indexOf('clientWss.on("connection"');
  const end = relaySrc.indexOf('ws.on("close"', start);
  assert.ok(start > -1 && end > start, "clientWss handler slice found");
  return relaySrc.slice(start, end);
}

test("clientWss has one sendClientFrame helper tracking bytesOut + readyState", () => {
  const slice = clientWssSlice();
  // v10.6 (round 008): sendClientFrame delegates to the shared
  // sendWsJsonWithTelemetry helper (also used by server-initiated
  // disconnect/revoke/notice frames).
  assert.match(slice, /const sendClientFrame = \(ws, meta, obj\) => \{/);
  assert.match(slice, /return sendWsJsonWithTelemetry\(ws, meta, obj\);/);
  assert.match(relaySrc, /function sendWsJsonWithTelemetry\(ws, meta, payload\) \{/);
  assert.match(relaySrc, /meta\.bytesOut = \(meta\.bytesOut \|\| 0\) \+ Buffer\.byteLength\(respStr, "utf8"\);/);
  assert.match(relaySrc, /if \(!ws \|\| ws\.readyState !== 1\) return false;/);
  // bytesOut is written in exactly one place in relay.js: the helper.
  assert.equal((relaySrc.match(/meta\.bytesOut =/g) || []).length, 1);
  assert.equal((slice.match(/meta\.bytesOut =/g) || []).length, 0);
  // No raw ws.send left in the whole client handler.
  assert.equal((slice.match(/ws\.send\(/g) || []).length, 0);
});

test("every clientWss frame site goes through sendClientFrame", () => {
  const slice = clientWssSlice();
  const calls = (slice.match(/sendClientFrame\(ws, meta, \{/g) || []).length;
  // invalid JSON, pong, rate-limit 429, concurrency 429, pipeline success,
  // pub/sub success, cmd success, invalid-cmd 400, catch error (9) +
  // direct_peer_register / direct_peer_unregister responses (6) +
  // mesh_session_bound (1) = 16 sites.
  assert.equal(calls, 16);
  assert.match(slice, /sendClientFrame\(ws, meta, \{ id: null, ok: false, error: "Invalid JSON" \}\)/);
  assert.match(slice, /code: 429, error: "Token rate limit exceeded"/);
  assert.match(slice, /code: 429, error: "Client WS concurrency limit reached"/);
});

// --- 3. Single-command primitive validation before PUBLISH/PUBSUB ----------

test("areAllArgsPrimitives rejects nested objects/arrays and empty commands", () => {
  assert.equal(areAllArgsPrimitives(["PUBLISH", "chan", "msg"]), true);
  assert.equal(areAllArgsPrimitives(["PUBLISH", { bad: 1 }, "msg"]), false);
  assert.equal(areAllArgsPrimitives(["PUBLISH", ["chan"], "msg"]), false);
  assert.equal(areAllArgsPrimitives(["SET", "k", null]), false);
  assert.equal(areAllArgsPrimitives(["SET", "k", NaN]), false);
  assert.equal(areAllArgsPrimitives([]), false);
  assert.equal(areAllArgsPrimitives("PUBLISH"), false);
});

test("HTTP handleSingleCmd validates primitives before PUBLISH/PUBSUB branch", () => {
  const start = serverSrc.indexOf("async function handleSingleCmd");
  const end = serverSrc.indexOf("async function handlePipelineCmd", start);
  const slice = serverSrc.slice(start, end);
  const validateAt = slice.indexOf("isValidRedisCommandArray(req.body)");
  const publishAt = slice.indexOf("publishToScope(");
  assert.ok(validateAt > -1, "shared command validation present");
  assert.ok(publishAt > validateAt, "validation runs before publishToScope");
  assert.doesNotMatch(slice, /areAllArgsPrimitives\(req\.body\)/);
  assert.match(slice, /res\.status\(400\)\.json\(\{ ok: false, error: "Command must be a non-empty array/);
});

test("WS cmd handler validates primitives before PUBLISH/PUBSUB branch", () => {
  const start = relaySrc.indexOf("if (Array.isArray(cmd) && cmd.length)");
  assert.ok(start > -1);
  const slice = relaySrc.slice(start, start + 4000);
  const validateAt = slice.indexOf("isValidRedisCommandArray(cmd)");
  const publishAt = slice.indexOf("publishToScope(");
  assert.ok(validateAt > -1, "shared command validation present");
  assert.ok(publishAt > validateAt, "validation runs before publishToScope");
  assert.doesNotMatch(slice, /areAllArgsPrimitives\(cmd\)/);
  assert.match(slice, /statusCode: 400/);
});

// --- 4. Support attachment serving defense-in-depth ------------------------

test("allowed image/video attachments serve inline with their real MIME", () => {
  assert.deepEqual(
    resolveAttachmentServeHeaders({ mimeType: "image/png", filename: "shot.png", kind: "image" }),
    { contentType: "image/png", disposition: "inline", filename: "shot.png" }
  );
  assert.equal(resolveAttachmentServeHeaders({ mimeType: "video/mp4", filename: "clip.mp4" }).disposition, "inline");
  // MIME parameters/case from a tampered DB row are normalized, not trusted.
  assert.equal(resolveAttachmentServeHeaders({ mimeType: "IMAGE/JPEG; charset=x", filename: "a.jpg" }).contentType, "image/jpeg");
});

test("allowed log attachments download instead of rendering inline", () => {
  assert.deepEqual(
    resolveAttachmentServeHeaders({ mimeType: "text/plain", filename: "log.txt", kind: "image" }),
    { contentType: "text/plain", disposition: "attachment", filename: "log.txt" }
  );
  assert.equal(resolveAttachmentServeHeaders({ mimeType: "application/json", filename: "d.json" }).disposition, "attachment");
});

test("unexpected MIME is forced to octet-stream download", () => {
  for (const mimeType of ["text/html", "image/svg+xml", "application/x-msdownload", "", null, undefined]) {
    const out = resolveAttachmentServeHeaders({ mimeType, filename: "evil.html", kind: "image" });
    assert.equal(out.contentType, "application/octet-stream", String(mimeType));
    assert.equal(out.disposition, "attachment", String(mimeType));
  }
});

test("attachment filename is stripped of header-breaking characters", () => {
  const dirty = 'a\r\nb"c;d\\e/f\x00g.png';
  const safe = sanitizeAttachmentFilename(dirty);
  assert.doesNotMatch(safe, /[\r\n"\\\/;\x00-\x1f\x7f]/);
  assert.equal(safe, "a__b_c_d_e_f_g.png");
  assert.equal(sanitizeAttachmentFilename(""), "file");
  assert.equal(sanitizeAttachmentFilename(null), "file");
  assert.equal(sanitizeAttachmentFilename(".."), "file");
  assert.equal(sanitizeAttachmentFilename("normal name (1).png"), "normal name (1).png");
});

test("attachment route sets CSP sandbox + nosniff and uses the helper", () => {
  assert.match(supportSrc, /resolveAttachmentServeHeaders\(att\)/);
  assert.match(supportSrc, /res\.setHeader\("Content-Security-Policy", "default-src 'none'; sandbox"\);/);
  assert.match(supportSrc, /res\.setHeader\("X-Content-Type-Options", "nosniff"\);/);
  assert.match(supportSrc, /ALLOWED_MIMES\.has\(mime\)/);
  assert.doesNotMatch(supportSrc, /res\.setHeader\("Content-Type", att\.mimeType/);
});
