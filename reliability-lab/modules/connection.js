"use strict";

const path = require("path");
const { performance } = require("perf_hooks");
const { REPO_ROOT } = require("../lib/env");
const { LocalGatewayHarness } = require("../lib/harness");
const { RedRelayClient } = require(path.join(REPO_ROOT, "redrelay-sdk", "src", "client"));

async function waitFor(predicate, timeoutMs = 4000, stepMs = 30) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function unwrap(v) {
  return v && typeof v === "object" && "result" in v ? v.result : v;
}

async function runConnection(opts = {}, emit = () => {}) {
  const t0 = performance.now();
  const cases = [];
  const metrics = {
    connectMs: null,
    reconnectDurationsMs: [],
    reconnectAttempts: 0,
    reconnectSuccesses: 0,
    unexpectedDisconnects: 0
  };

  const gw = new LocalGatewayHarness();
  const { url, token } = await gw.start();

  try {
    // 1. Normal establishment & roundtrip
    const c1 = new RedRelayClient({ url, token, db: 0, allowInsecure: true, reconnectBaseMs: 80, reconnectMaxMs: 300 });
    try {
      const tc0 = performance.now();
      await c1.connect();
      const pVal = unwrap(await c1.cmd(["PING"]));
      metrics.connectMs = Number((performance.now() - tc0).toFixed(2));
      await c1.cmd(["SET", "conn:k1", "ok"]);
      const rVal = unwrap(await c1.cmd(["GET", "conn:k1"]));
      cases.push({
        id: "normal_connect_and_roundtrip",
        status: pVal === "PONG" && rVal === "ok" ? "PASS" : "FAIL",
        detail: `connectMs=${metrics.connectMs}ms ping=${pVal} readback=${rVal}`
      });

      // 2. Repeated unexpected WS drops & automatic reconnection
      const dropRounds = 3;
      let allRecovered = true;
      for (let i = 0; i < dropRounds; i++) {
        metrics.reconnectAttempts++;
        const tr0 = performance.now();
        gw.dropAllClients(1006, "Lab simulated drop #" + (i + 1));
        await waitFor(() => gw.sockets.size === 0, 1000, 15);
        const reconnected = await waitFor(() => gw.sockets.size > 0, 3500, 25);
        if (reconnected) {
          const checkVal = unwrap(await c1.cmd(["GET", "conn:k1"]));
          if (checkVal === "ok") {
            metrics.reconnectSuccesses++;
            metrics.reconnectDurationsMs.push(Number((performance.now() - tr0).toFixed(2)));
          } else {
            allRecovered = false;
          }
        } else {
          allRecovered = false;
        }
      }
      cases.push({
        id: "repeated_ws_disconnect_recovery",
        status: allRecovered ? "PASS" : "FAIL",
        detail: `recovered=${metrics.reconnectSuccesses}/${dropRounds} durationsMs=${JSON.stringify(metrics.reconnectDurationsMs)}`
      });
    } finally {
      c1.close();
    }

    // 3. Invalid credentials rejection (401)
    const badClient = new RedRelayClient({ url, token: "jrt_invalid_secret_0000", db: 0, allowInsecure: true, reconnectBaseMs: 50, timeoutMs: 1200 });
    try {
      let errMsg = "";
      let rejected = false;
      try {
        await badClient.connect();
        await badClient.cmd(["PING"]);
      } catch (err) {
        errMsg = err && err.message ? err.message : String(err);
        rejected = /401|unauth|closed|reject|disconnect|unexpected/i.test(errMsg);
      }
      cases.push({
        id: "invalid_credentials_rejected",
        status: rejected ? "PASS" : "FAIL",
        detail: rejected ? ("Rejected cleanly: " + errMsg) : ("Not rejected as expected: " + (errMsg || "no error"))
      });
    } finally {
      badClient.close();
    }

    // 4. Transient 503 handshake rejection -> auto-recovery once server clears
    gw.rejectHandshakeStatus = 503;
    const c503 = new RedRelayClient({ url, token, db: 0, allowInsecure: true, reconnectBaseMs: 80, reconnectMaxMs: 250, timeoutMs: 2500 });
    try {
      c503.connect().catch(() => {});
      await new Promise((r) => setTimeout(r, 180));
      gw.rejectHandshakeStatus = 0;
      const recovered = await waitFor(() => gw.sockets.size > 0, 3000);
      const pv = recovered ? unwrap(await c503.cmd(["PING"])) : null;
      cases.push({
        id: "transient_503_handshake_recovery",
        status: pv === "PONG" ? "PASS" : "FAIL",
        detail: pv === "PONG" ? "Recovered cleanly after transient 503" : "Failed to recover after 503"
      });
    } finally {
      gw.rejectHandshakeStatus = 0;
      c503.close();
    }

    // 5. Server-side 4401 token revocation stops reconnect loop
    const cRev = new RedRelayClient({ url, token, db: 0, allowInsecure: true, reconnectBaseMs: 60, reconnectMaxMs: 120 });
    try {
      await cRev.connect();
      await cRev.cmd(["PING"]);
      let sawRevoked = false;
      cRev.on("revoked", () => { sawRevoked = true; });
      gw.dropAllClients(4401, "Token revoked by test");
      await new Promise((r) => setTimeout(r, 350));
      const stayedClosed = gw.sockets.size === 0;
      cases.push({
        id: "fatal_4401_revocation_no_reconnect_storm",
        status: stayedClosed ? "PASS" : "FAIL",
        detail: `stayedClosed=${stayedClosed} revokedEvent=${sawRevoked}`
      });
    } finally {
      cRev.close();
    }
  } finally {
    await gw.stop();
  }

  emit({ module: "connection", message: "Connection reliability checks complete" });
  const failed = cases.some((c) => c.status === "FAIL");
  return {
    module: "connection",
    status: failed ? "FAIL" : "PASS",
    durationMs: Math.round(performance.now() - t0),
    note: `Reconnect rate ${metrics.reconnectSuccesses}/${metrics.reconnectAttempts}`,
    metrics,
    cases
  };
}

module.exports = { runConnection };
