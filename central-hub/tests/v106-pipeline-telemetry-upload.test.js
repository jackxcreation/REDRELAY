"use strict";
// v10.6: pipeline command-head parity, server-initiated WS frame
// bytesOut telemetry, and support attachment magic-byte verification
// (REDRELAY_LOOP round 008).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  areAllArgsPrimitives,
  isValidRedisCommandArray,
  sendWsJsonWithTelemetry
} = require("../src/relay");
const { verifyAttachmentBufferMatchesMime } = require("../src/support-orchestrator");

const serverSrc = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
const relaySrc = fs.readFileSync(path.join(__dirname, "..", "src", "relay.js"), "utf8");
const supportSrc = fs.readFileSync(path.join(__dirname, "..", "src", "support-orchestrator.js"), "utf8");

// --- 1. Shared command-array validation ------------------------------------

test("isValidRedisCommandArray accepts real commands", () => {
  assert.equal(isValidRedisCommandArray(["GET", "k"]), true);
  assert.equal(isValidRedisCommandArray([" set ", "k", 1]), true);
  assert.equal(isValidRedisCommandArray(["PING"]), true);
  assert.equal(isValidRedisCommandArray(["INCRBY", "k", -5]), true);
  assert.equal(isValidRedisCommandArray(["SET", "k", ""]), true);
});

test("isValidRedisCommandArray rejects blank/numeric heads and bad args", () => {
  for (const bad of [
    [], [""], ["   "], ["   ", "k"], [123], [123, "k"], [0, "k"],
    ["GET", { x: 1 }], ["GET", [1]], ["GET", NaN], ["GET", Infinity],
    ["GET", null], ["GET", true], ["GET", undefined],
    "GET", null, undefined, 123, {}, true
  ]) {
    assert.equal(isValidRedisCommandArray(bad), false, JSON.stringify(bad));
  }
});

test("areAllArgsPrimitives keeps exact backward compatibility", () => {
  // The primitive check alone still accepts blank/numeric heads; the new
  // shared gate above is what rejects them at the gateway entrypoints.
  assert.equal(areAllArgsPrimitives([""]), true);
  assert.equal(areAllArgsPrimitives(["   ", "k"]), true);
  assert.equal(areAllArgsPrimitives([123]), true);
  assert.equal(areAllArgsPrimitives([]), false);
  assert.equal(areAllArgsPrimitives(["GET", { x: 1 }]), false);
});

test("all 4 HTTP/WS command + pipeline entrypoints enforce the shared gate", () => {
  // HTTP single + HTTP pipeline (server.js), before keyPrefix/range/exec.
  const singleStart = serverSrc.indexOf("async function handleSingleCmd");
  const pipeStart = serverSrc.indexOf("async function handlePipelineCmd");
  const single = serverSrc.slice(singleStart, pipeStart);
  const httpPipe = serverSrc.slice(pipeStart, pipeStart + 2500);
  assert.ok(single.indexOf("isValidRedisCommandArray(req.body)") > -1);
  assert.ok(single.indexOf("isValidRedisCommandArray(req.body)") < single.indexOf("publishToScope("));
  assert.ok(httpPipe.indexOf("isValidRedisCommandArray(item)") > -1);
  assert.ok(httpPipe.indexOf("isValidRedisCommandArray(item)") < httpPipe.indexOf("checkKeyPrefixScope("));
  assert.ok(httpPipe.indexOf("isValidRedisCommandArray(item)") < httpPipe.indexOf("checkCommandRangeSafety("));
  assert.match(httpPipe, /res\.status\(400\)/);
  // WS pipeline + WS cmd (relay.js), before keyPrefix/range/exec.
  const wsPipeStart = relaySrc.indexOf("if (Array.isArray(pipeline) && pipeline.length)");
  const wsCmdStart = relaySrc.indexOf("if (Array.isArray(cmd) && cmd.length)");
  const wsPipe = relaySrc.slice(wsPipeStart, wsCmdStart);
  const wsCmd = relaySrc.slice(wsCmdStart, wsCmdStart + 4000);
  assert.ok(wsPipe.indexOf("isValidRedisCommandArray(item)") > -1);
  assert.ok(wsPipe.indexOf("isValidRedisCommandArray(item)") < wsPipe.indexOf("checkKeyPrefixScope("));
  assert.ok(wsPipe.indexOf("isValidRedisCommandArray(item)") < wsPipe.indexOf("checkCommandRangeSafety("));
  assert.ok(wsCmd.indexOf("isValidRedisCommandArray(cmd)") > -1);
  assert.ok(wsCmd.indexOf("isValidRedisCommandArray(cmd)") < wsCmd.indexOf("publishToScope("));
  assert.match(wsPipe, /statusCode: 400/);
  // No entrypoint still uses the weaker primitive-only gate on user input.
  assert.doesNotMatch(serverSrc, /areAllArgsPrimitives\(/);
  assert.doesNotMatch(relaySrc, /areAllArgsPrimitives\((item|cmd)\)/);
});

// --- 2. Server-initiated WS frame bytesOut telemetry ------------------------

test("sendWsJsonWithTelemetry sends and counts bytes on an open socket", () => {
  const sent = [];
  const ws = { readyState: 1, send(s) { sent.push(s); } };
  const meta = { bytesOut: 10 };
  assert.equal(sendWsJsonWithTelemetry(ws, meta, { type: "session_revoked", reason: "x" }), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]), { type: "session_revoked", reason: "x" });
  assert.equal(meta.bytesOut, 10 + Buffer.byteLength(sent[0], "utf8"));
  // Pre-stringified payload (broadcast path) is sent as-is and counted.
  assert.equal(sendWsJsonWithTelemetry(ws, meta, '{"type":"hub_notice"}'), true);
  assert.equal(sent[1], '{"type":"hub_notice"}');
  assert.equal(meta.bytesOut, 10 + Buffer.byteLength(sent[0], "utf8") + Buffer.byteLength(sent[1], "utf8"));
  // Missing meta still sends (revoke path may have no tokenMeta).
  assert.equal(sendWsJsonWithTelemetry(ws, null, { ok: true }), true);
  assert.equal(sent.length, 3);
});

test("sendWsJsonWithTelemetry never sends or counts on a non-open socket", () => {
  for (const readyState of [0, 2, 3]) {
    let sends = 0;
    const ws = { readyState, send() { sends++; } };
    const meta = { bytesOut: 7 };
    assert.equal(sendWsJsonWithTelemetry(ws, meta, { type: "session_disconnected" }), false);
    assert.equal(sends, 0);
    assert.equal(meta.bytesOut, 7);
  }
  assert.equal(sendWsJsonWithTelemetry(null, { bytesOut: 0 }, { ok: true }), false);
  assert.equal(sendWsJsonWithTelemetry(undefined, null, { ok: true }), false);
});

test("disconnect/revoke/notice frames track bytesOut via the shared helper", () => {
  for (const fn of ["disconnectClientConnection", "disconnectMatchingClientConnections", "revokeTokenSessions", "broadcastNoticeToNodeClients"]) {
    const start = relaySrc.indexOf("function " + fn + "(");
    assert.ok(start > -1, fn + " found");
    const slice = relaySrc.slice(start, start + 1400);
    assert.match(slice, /sendWsJsonWithTelemetry\(/, fn + " uses telemetry helper");
    assert.doesNotMatch(slice, /ws\.send\(JSON\.stringify/, fn + " has no raw JSON ws.send");
  }
  // sendClientFrame delegates to the same helper; bytesOut has one writer.
  assert.match(relaySrc, /return sendWsJsonWithTelemetry\(ws, meta, obj\);/);
  assert.equal((relaySrc.match(/meta\.bytesOut =/g) || []).length, 1);
  // pingClientConnection is a WS protocol ping, not a JSON frame.
  const pingStart = relaySrc.indexOf("function pingClientConnection(");
  const pingSlice = relaySrc.slice(pingStart, pingStart + 1800);
  assert.match(pingSlice, /ws\.ping\(Buffer\.from\("rr"\)\)/);
  assert.doesNotMatch(pingSlice, /ws\.send\(/);
});

// --- 3. Attachment magic-byte verification ----------------------------------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR....")]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("JFIF")]);
const GIF = Buffer.from("GIF89a....", "ascii");
const GIF87 = Buffer.from("GIF87a....", "ascii");
const WEBP = Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ", "ascii")]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom", "ascii")]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from([0x93, 0x42, 0x82, 0x88])]);
const HTML = Buffer.from("<html><script>alert(1)</script></html>", "utf8");
const ELF = Buffer.concat([Buffer.from([0x7f]), Buffer.from("ELF", "ascii"), Buffer.alloc(16)]);
const PE = Buffer.concat([Buffer.from("MZ", "ascii"), Buffer.alloc(32)]);

test("verifyAttachmentBufferMatchesMime accepts real magic headers", () => {
  assert.equal(verifyAttachmentBufferMatchesMime("image/png", PNG).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("image/jpeg", JPG).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("image/gif", GIF).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("image/gif", GIF87).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("image/webp", WEBP).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("video/mp4", MP4).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("video/webm", WEBM).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("text/plain", Buffer.from("log line\nok\n", "utf8")).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("application/json", Buffer.from('{"a":1}', "utf8")).ok, true);
  assert.equal(verifyAttachmentBufferMatchesMime("application/json", Buffer.from("[1,2,3]", "utf8")).ok, true);
  // MIME case/parameters are normalized like the serving path.
  assert.equal(verifyAttachmentBufferMatchesMime("IMAGE/PNG; charset=x", PNG).ok, true);
});

test("verifyAttachmentBufferMatchesMime rejects spoofed content", () => {
  for (const [mime, buf] of [
    ["image/png", HTML], ["image/png", ELF], ["image/png", PE],
    ["image/jpeg", HTML], ["image/jpeg", PNG],
    ["image/png", JPG], ["image/gif", PNG], ["image/webp", PNG],
    ["video/mp4", HTML], ["video/mp4", WEBM],
    ["video/webm", HTML], ["video/webm", MP4], ["video/webm", ELF],
    ["application/json", HTML], ["application/json", ELF],
    ["image/png", Buffer.from([0x89, 0x50])], // truncated signature
    ["image/webp", Buffer.from("RIFF....WAVE", "ascii")],
    ["video/mp4", Buffer.from("ftyp", "ascii")], // ftyp at wrong offset
    ["text/html", HTML], ["image/svg+xml", HTML], ["", PNG],
    ["image/png", Buffer.alloc(0)], ["image/png", null], ["image/png", "not a buffer"]
  ]) {
    const out = verifyAttachmentBufferMatchesMime(mime, buf);
    assert.equal(out.ok, false, mime + " must reject spoofed/short buffer");
    assert.equal(typeof out.error, "string");
  }
});

test("text/plain and application/json reject NUL bytes and invalid JSON", () => {
  assert.equal(verifyAttachmentBufferMatchesMime("text/plain", Buffer.from([0x61, 0x00, 0x62])).ok, false);
  assert.equal(verifyAttachmentBufferMatchesMime("text/plain", ELF).ok, false);
  assert.equal(verifyAttachmentBufferMatchesMime("application/json", Buffer.from([0x7b, 0x00, 0x7d])).ok, false);
  assert.equal(verifyAttachmentBufferMatchesMime("application/json", Buffer.from("{not json", "utf8")).ok, false);
  assert.equal(verifyAttachmentBufferMatchesMime("application/json", Buffer.from("", "utf8")).ok, false);
});

test("parseAttachments verifies magic bytes and throws 400 on spoof", () => {
  const start = supportSrc.indexOf("function parseAttachments(");
  assert.ok(start > -1);
  const slice = supportSrc.slice(start, start + 3000);
  const verifyAt = slice.indexOf("verifyAttachmentBufferMatchesMime(mime, buf)");
  const pushAt = slice.indexOf("parsed.push(");
  assert.ok(verifyAt > -1, "magic-byte verification present");
  assert.ok(pushAt > verifyAt, "verification runs before the attachment is stored");
  assert.match(slice, /Unsupported or spoofed attachment content for " \+ mime/);
  assert.match(slice, /statusCode: 400/);
  assert.match(supportSrc, /verifyAttachmentBufferMatchesMime,/);
});
