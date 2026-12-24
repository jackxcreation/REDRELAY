"use strict";
// v10.7: command guards reject blank/numeric heads, agent WS control
// frames go through one safe helper, strict base64 attachments and
// credential-free external URLs (REDRELAY_LOOP round 009).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  checkCommandRangeSafety,
  checkKeyPrefixScope,
  areAllArgsPrimitives,
  sendAgentControlFrame
} = require("../src/relay");
const {
  decodeStrictBase64Attachment,
  cleanExternalUrl,
  parseAttachments,
  MAX_SINGLE_ATT_BASE64_CHARS
} = require("../src/support-orchestrator");

const relaySrc = fs.readFileSync(path.join(__dirname, "..", "src", "relay.js"), "utf8");
const supportSrc = fs.readFileSync(path.join(__dirname, "..", "src", "support-orchestrator.js"), "utf8");

// --- 1. Guards reject blank / non-string command heads ----------------------

test("checkCommandRangeSafety rejects blank and numeric command heads", () => {
  for (const bad of [[""], ["   ", "k"], [123, "k"], [0, "k"], []]) {
    assert.equal(checkCommandRangeSafety(bad).ok, false, JSON.stringify(bad));
  }
  // Legitimate commands keep passing exactly as before.
  assert.equal(checkCommandRangeSafety(["GET", "app:k"]).ok, true);
  assert.equal(checkCommandRangeSafety(["LRANGE", "app:list", "0", "99"]).ok, true);
  assert.equal(checkCommandRangeSafety(["PING"]).ok, true);
});

test("checkKeyPrefixScope rejects blank and numeric heads for every principal", () => {
  const principals = [
    { isAdmin: false, keyPrefix: "app:" },
    { isAdmin: true, keyPrefix: "app:" },
    { isAdmin: false, keyPrefix: "" },
    null
  ];
  for (const principal of principals) {
    for (const bad of [[""], ["   ", "app:k"], [123, "app:k"]]) {
      assert.equal(checkKeyPrefixScope(principal, bad), false,
        JSON.stringify(bad) + " / " + JSON.stringify(principal));
    }
  }
  assert.equal(checkKeyPrefixScope(principals[0], ["GET", "app:k"]), true);
  assert.equal(checkKeyPrefixScope(principals[0], ["GET", "other:k"]), false);
  assert.equal(checkKeyPrefixScope(principals[0], ["PING"]), true);
});

test("areAllArgsPrimitives keeps its exact round-008 behaviour", () => {
  assert.equal(areAllArgsPrimitives([""]), true);
  assert.equal(areAllArgsPrimitives([123, "k"]), true);
  assert.equal(areAllArgsPrimitives(["GET", { bad: 1 }]), false);
  assert.equal(areAllArgsPrimitives([]), false);
});

// --- 2. sendAgentControlFrame ----------------------------------------------

function fakeWs(readyState) {
  return {
    readyState,
    sent: [],
    send(frame) { this.sent.push(frame); }
  };
}

test("sendAgentControlFrame sends on an open record socket and counts it", () => {
  const rec = { ws: fakeWs(1) };
  assert.equal(sendAgentControlFrame(rec, { type: "cancel_req", reqId: "r1" }), true);
  assert.deepEqual(rec.ws.sent, [JSON.stringify({ type: "cancel_req", reqId: "r1" })]);
  assert.equal(rec.controlFramesSent, 1);
  assert.equal(rec.controlBytesOut, Buffer.byteLength(rec.ws.sent[0], "utf8"));
  // Bare ws works too, pre-stringified payload passes through.
  const ws = fakeWs(1);
  assert.equal(sendAgentControlFrame(ws, "{\"type\":\"reconnect\"}"), true);
  assert.deepEqual(ws.sent, ["{\"type\":\"reconnect\"}"]);
});

test("sendAgentControlFrame skips closed/missing/throwing sockets safely", () => {
  for (const state of [0, 2, 3]) {
    const rec = { ws: fakeWs(state) };
    assert.equal(sendAgentControlFrame(rec, { type: "cancel_req" }), false);
    assert.equal(rec.ws.sent.length, 0);
    assert.equal(rec.controlFramesSent || 0, 0);
  }
  assert.equal(sendAgentControlFrame(null, { type: "x" }), false);
  assert.equal(sendAgentControlFrame({}, { type: "x" }), false);
  assert.equal(sendAgentControlFrame({ ws: null }, { type: "x" }), false);
  const throwing = { ws: { readyState: 1, send() { throw new Error("boom"); } } };
  assert.equal(sendAgentControlFrame(throwing, { type: "x" }), false);
  assert.equal(throwing.controlFramesSent || 0, 0);
  const circular = { type: "x" };
  circular.self = circular;
  assert.equal(sendAgentControlFrame({ ws: fakeWs(1) }, circular), false);
});

test("cancel_req and agent reconnect sites use sendAgentControlFrame", () => {
  assert.match(relaySrc, /sendAgentControlFrame\(rec, \{ type: "cancel_req", reqId \}\);/);
  assert.match(relaySrc, /sendAgentControlFrame\(rec, \{ type: "cancel_req", reqId, correlationId \}\);/);
  assert.match(relaySrc, /sendAgentControlFrame\(rec, \{ type: "reconnect", afterMs: jitter, reason: "Hub restarting" \}\);/);
  // No raw JSON send to an agent socket left; the only rec.ws.send is
  // the main sendToNode frame with its async callback error handling.
  assert.doesNotMatch(relaySrc, /rec\.ws\.send\(JSON\.stringify/);
  assert.match(relaySrc, /rec\.ws\.send\(encodedFrame, \(err\) => \{ if \(err\) cleanupSendErr\(\); \}\);/);
  // Client-socket reconnect goes through the telemetry helper instead.
  assert.match(relaySrc, /sendWsJsonWithTelemetry\(ws, ws\.tokenMeta, \{ type: "reconnect"/);
});

// --- 3. Strict base64 + URL credentials -------------------------------------

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PNG_B64 = PNG_BYTES.toString("base64");

test("decodeStrictBase64Attachment accepts valid base64 in all clean forms", () => {
  for (const input of [
    PNG_B64,
    "data:image/png;base64," + PNG_B64,
    "  " + PNG_B64.slice(0, 8) + "\r\n " + PNG_B64.slice(8) + "  ",
    "YWJjZA==" // "abcd", canonical padded form
  ]) {
    const out = decodeStrictBase64Attachment(input);
    assert.equal(out.ok, true, JSON.stringify(input));
    assert.ok(Buffer.isBuffer(out.buffer));
  }
  assert.deepEqual(decodeStrictBase64Attachment(PNG_B64).buffer, PNG_BYTES);
  assert.equal(decodeStrictBase64Attachment("YWJjZA==").buffer.toString(), "abcd");
});

test("decodeStrictBase64Attachment rejects malformed base64 with 400", () => {
  for (const bad of [
    "abc$defg",            // invalid alphabet character
    "not!valid!base64==",  // junk Buffer.from used to silently skip
    "YWJ",                 // unpadded / length not multiple of 4
    "YWJjZA",              // missing padding
    "AR==",                // non-canonical trailing bits
    "====",
    "",
    "   ",
    "data:text/plain,SGVsbG8=", // data URL without ;base64 marker
    null,
    123,
    undefined
  ]) {
    const out = decodeStrictBase64Attachment(bad);
    assert.equal(out.ok, false, JSON.stringify(bad));
    assert.equal(out.statusCode, 400, JSON.stringify(bad));
    assert.equal(out.error, "Invalid base64 attachment encoding");
  }
});

test("oversized base64 is rejected with 413 before decoding", () => {
  const oversized = "A".repeat(MAX_SINGLE_ATT_BASE64_CHARS + 4);
  const out = decodeStrictBase64Attachment(oversized);
  assert.equal(out.ok, false);
  assert.equal(out.statusCode, 413);
  assert.match(supportSrc, /MAX_SINGLE_ATT_BASE64_CHARS = Math\.ceil\(MAX_SINGLE_ATT_BYTES \* 4 \/ 3\) \+ 64;/);
});

test("parseAttachments throws 400 on malformed and 413 on oversized base64", () => {
  assert.throws(
    () => parseAttachments([{ filename: "x.png", mimeType: "image/png", dataBase64: "abc$defg" }]),
    (err) => err.statusCode === 400 && /Invalid base64/.test(err.message)
  );
  assert.throws(
    () => parseAttachments([{
      filename: "big.png",
      mimeType: "image/png",
      dataBase64: "A".repeat(MAX_SINGLE_ATT_BASE64_CHARS + 4)
    }]),
    (err) => err.statusCode === 413
  );
  const parsed = parseAttachments([{
    filename: "shot.png",
    mimeType: "image/png",
    dataBase64: "data:image/png;base64," + PNG_B64
  }]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].sizeBytes, PNG_BYTES.length);
  // Empty attachment payloads are still skipped, not an error.
  assert.deepEqual(parseAttachments([{ filename: "e.png", mimeType: "image/png", dataBase64: "" }]), []);
});

test("cleanExternalUrl rejects embedded credentials, keeps clean URLs", () => {
  assert.equal(cleanExternalUrl("https://user:pass@example.com/x"), "");
  assert.equal(cleanExternalUrl("https://user@example.com/x"), "");
  assert.equal(cleanExternalUrl("http://:pass@example.com/x"), "");
  assert.equal(cleanExternalUrl("https://example.com/x?y=1"), "https://example.com/x?y=1");
  assert.equal(cleanExternalUrl("javascript:alert(1)"), "");
  assert.equal(cleanExternalUrl(""), "");
  assert.equal(cleanExternalUrl(null), "");
});
