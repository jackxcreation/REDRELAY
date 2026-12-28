"use strict";

const config = require("./config");
const security = require("./security");
const telemetry = require("./telemetry");
const platform = require("./platform");
const termuxEnv = require("./termux-env");
const { BackupManager } = require("./backup-manager");
const { BackupWorker } = require("./backup-worker");
const { RedisManager } = require("./redis-manager");
const { HubUplink } = require("./uplink");
const { DirectPeerManager, validateDirectAcceptUrl, isPrivateOrReservedIp } = require("./direct-peer-manager");
const { EdgeRelay } = require("./edge-relay");
const { MeshTunnelClient } = require("./mesh-tunnel-client");
const { WebRtcTransportAdapter, encodeChunkedFrames, ChunkReassembler } = require("./webrtc-transport");
const meshCrypto = require("./mesh-crypto");
const { getDeviceFingerprint, computeFingerprint } = require("./device-fingerprint");

module.exports = {
  AGENT_VERSION: config.AGENT_VERSION,
  config, security, telemetry, platform, termuxEnv, BackupManager, BackupWorker, RedisManager, HubUplink,
  DirectPeerManager, validateDirectAcceptUrl, isPrivateOrReservedIp,
  EdgeRelay, MeshTunnelClient, WebRtcTransportAdapter, encodeChunkedFrames, ChunkReassembler, meshCrypto,
  getDeviceFingerprint, computeFingerprint
};
