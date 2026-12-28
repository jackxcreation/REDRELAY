"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const { DirectPeerManager } = require("../src/direct-peer-manager");

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1; // OPEN
    this.bufferedAmount = 0;
    this.closedWith = null;
    this.sent = [];
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code, reason) {
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason || ""));
  }
}

function makeGrant(sessionId, tokenId, appName) {
  return {
    type: "direct_peer_connect",
    peerSessionId: sessionId,
    acceptUrl: "wss://app.example.org/redrelay-peer",
    jwt: "fake.jwt.token",
    grant: {
      peerSessionId: sessionId,
      ownerId: "u1",
      tokenId,
      appName,
      logicalNodeId: "nd_1",
      activeNodeId: "nd_1",
      allowedDbs: [0, 1],
      role: "readwrite",
      keyPrefix: "",
      rateLimitPerMin: 600,
      fencingEpoch: 1,
      endpointId: "ep_1"
    }
  };
}

describe("Agent DirectPeerManager live session tracking & kick/revoke", () => {
  it("tracks sessions, emits direct_peer_sessions on connect/kick, and supports revokeByTokenId", async () => {
    const events = [];
    const sockets = new Map();
    const mgr = new DirectPeerManager(
      { nodeId: "nd_1" },
      { async execCommand() { return { result: "OK", ms: 0.1 }; } },
      {
        onPeerEvent: (ev) => events.push(ev),
        _wsFactory: async (_url, ctx) => {
          const ws = new FakeWs();
          sockets.set(ctx.peerSessionId, ws);
          return ws;
        }
      }
    );

    await mgr.connectPeer(makeGrant("dps_a", "tok_1", "App One"));
    await mgr.connectPeer(makeGrant("dps_b", "tok_2", "App Two"));
    await mgr.connectPeer(makeGrant("dps_c", "tok_1", "App One Worker"));

    const active = mgr.listActiveSessions();
    assert.equal(active.length, 3);
    assert.equal(active.find((s) => s.sessionId === "dps_a").appName, "App One");

    const frame = mgr.buildSessionsFrame();
    assert.equal(frame.type, "direct_peer_sessions");
    assert.equal(frame.nodeId, "nd_1");
    assert.equal(frame.sessions.length, 3);

    // Local kick single session
    assert.equal(mgr.kickSession("dps_b", "Local UI kick"), true);
    assert.equal(sockets.get("dps_b").closedWith.code, 4401);
    assert.equal(mgr.listActiveSessions().length, 2);

    // Revoke by tokenId closes both remaining tok_1 sessions
    const revokedCount = mgr.revokeByTokenId("tok_1", "Token revoked");
    assert.equal(revokedCount, 2);
    assert.equal(mgr.listActiveSessions().length, 0);

    const sessionFrames = events.filter((e) => e.type === "direct_peer_sessions");
    assert.ok(sessionFrames.length >= 4);
    assert.equal(sessionFrames[sessionFrames.length - 1].sessions.length, 0);
  });
});
