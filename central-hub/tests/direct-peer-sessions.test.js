"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  activeNodes,
  directPeerService,
  listClientConnections,
  disconnectClientConnection
} = require("../src/relay");

describe("Central Hub direct_peer_sessions merge, owner isolation & remote kick", () => {
  it("stores direct sessions strictly scoped to ownerId and merges into listClientConnections", () => {
    const nodeId = "nd_sess_merge_1";
    const ownerA = "owner_alpha";
    const ownerB = "owner_beta";

    directPeerService.recordDirectPeerSessions(nodeId, ownerA, [
      {
        sessionId: "dps_merge_1",
        appName: "Shop API",
        tokenId: "tok_shop",
        remoteHost: "shop-api.onrender.com",
        connectedAt: Date.now() - 45_000,
        lastActivityAt: Date.now() - 2_000,
        commandsCount: 120,
        allowedDbs: [0, 1],
        role: "readwrite",
        bytesIn: 2048,
        bytesOut: 4096
      }
    ]);

    try {
      const ownerAConns = listClientConnections(nodeId, ownerA);
      assert.equal(ownerAConns.length, 1);
      assert.equal(ownerAConns[0].connId, "dps_merge_1");
      assert.equal(ownerAConns[0].transport, "direct");
      assert.equal(ownerAConns[0].nodeId, nodeId);
      assert.equal(ownerAConns[0].app, "Shop API");
      assert.equal(ownerAConns[0].reqCount, 120);

      // Strict owner isolation: Owner B sees zero sessions!
      const ownerBConns = listClientConnections(nodeId, ownerB);
      assert.equal(ownerBConns.length, 0);
    } finally {
      directPeerService.clearReportedSessionsForNode(nodeId);
    }
  });

  it("clears reported direct sessions when node disconnects", () => {
    const nodeId = "nd_sess_clear_1";
    directPeerService.recordDirectPeerSessions(nodeId, "owner_alpha", [
      { sessionId: "dps_clear_1", appName: "Worker", remoteHost: "worker.example.com" }
    ]);
    assert.equal(directPeerService.listDirectSessionsForNode(nodeId, "owner_alpha").length, 1);

    directPeerService.clearReportedSessionsForNode(nodeId);
    assert.equal(directPeerService.listDirectSessionsForNode(nodeId, "owner_alpha").length, 0);
  });

  it("sends direct_peer_revoke to Edge Node on owner kick and blocks cross-owner kick", () => {
    const nodeId = "nd_sess_kick_1";
    const ownerA = "owner_alpha";
    const ownerB = "owner_beta";
    const sentFrames = [];

    activeNodes.set(nodeId, {
      nodeId,
      ownerId: ownerA,
      ws: {
        readyState: 1,
        send(raw) { sentFrames.push(JSON.parse(raw)); }
      },
      controlFramesSent: 0,
      controlBytesOut: 0
    });

    directPeerService.recordDirectPeerSessions(nodeId, ownerA, [
      { sessionId: "dps_kick_1", appName: "Billing", tokenId: "tok_bill", remoteHost: "billing.example.com" }
    ]);

    try {
      // Cross-owner kick must fail and leave session intact!
      assert.equal(disconnectClientConnection("dps_kick_1", ownerB, "Evil kick"), false);
      assert.equal(sentFrames.length, 0);
      assert.equal(directPeerService.listDirectSessionsForNode(nodeId, ownerA).length, 1);

      // Owner kick succeeds, removes session, and sends direct_peer_revoke frame!
      assert.equal(disconnectClientConnection("dps_kick_1", ownerA, "Admin kick"), true);
      assert.equal(directPeerService.listDirectSessionsForNode(nodeId, ownerA).length, 0);
      assert.equal(sentFrames.length, 1);
      assert.equal(sentFrames[0].type, "direct_peer_revoke");
      assert.equal(sentFrames[0].peerSessionId, "dps_kick_1");
    } finally {
      activeNodes.delete(nodeId);
      directPeerService.clearReportedSessionsForNode(nodeId);
    }
  });
});
