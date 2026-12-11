"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

const UserSchema = new Schema({
  username: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
  passwordSalt: { type: String, required: true },
  passwordHash: { type: String, required: true },
  createdAt: { type: Date, default: Date.now }
});

const SessionSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true, index: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  ip: { type: String, default: "" },
  userAgent: { type: String, default: "" },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  createdAt: { type: Date, default: Date.now }
});

const NodeSchema = new Schema({
  nodeId: { type: String, required: true, unique: true, index: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  deviceId: { type: String, required: true, index: true },
  nodeName: { type: String, required: true },
  nodeSecretHash: { type: String, required: true },
  masterPasswordHash: { type: String, unique: true, sparse: true, index: true },
  masterPasswordHint: { type: String, default: "" },
  dbMeta: {
    type: Schema.Types.Mixed,
    default: () => ({ "0": { name: "Default Primary", desc: "Main Redis database", color: "#00e599" } })
  },
  group: { type: String, default: "default", trim: true },
  tags: { type: [String], default: [] },
  maintenance: { type: Boolean, default: false },
  agentVersion: { type: String, default: "unknown" },
  alertConfig: {
    type: Schema.Types.Mixed,
    default: () => ({
      latencyP95Ms: 120, errorRatePct: 5, cpuPct: 85, memoryPct: 85,
      tempC: 44, batteryLowPct: 15, queueDepth: 64, webhookUrl: ""
    })
  },
  revoked: { type: Boolean, default: false },
  status: { type: String, enum: ["online", "offline"], default: "offline" },
  profile: { type: Schema.Types.Mixed, default: {} },
  lastTelemetry: { type: Schema.Types.Mixed, default: null },
  lastRedisSummary: { type: Schema.Types.Mixed, default: null },
  lastSeenAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
NodeSchema.index({ ownerId: 1, deviceId: 1 });

const ApiTokenSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true, index: true },
  tokenPrefix: { type: String, required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  allowedDbs: { type: [Number], default: [0] },
  role: { type: String, enum: ["readwrite", "readonly"], default: "readwrite" },
  keyPrefix: { type: String, default: "" },
  rateLimitPerMin: { type: Number, default: 600 },
  revoked: { type: Boolean, default: false },
  lastUsedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});

const PairingSessionSchema = new Schema({
  pairingId: { type: String, required: true, unique: true, index: true },
  pairCode: { type: String, required: true, unique: true, index: true },
  pollSecretHash: { type: String, required: true },
  deviceId: { type: String, required: true },
  deviceName: { type: String, required: true },
  profile: { type: Schema.Types.Mixed, default: {} },
  initialTelemetry: { type: Schema.Types.Mixed, default: null },
  status: { type: String, enum: ["pending", "approving", "approved", "deferred", "rejected"], default: "pending" },
  approvedNodeId: { type: String, default: null },
  approvedNodeName: { type: String, default: null },
  approvedOwnerUsername: { type: String, default: null },
  approvedNodeSecretEnc: { type: String, default: null },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  createdAt: { type: Date, default: Date.now }
});

const AlertSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, required: true, index: true },
  code: { type: String, required: true, index: true },
  severity: { type: String, enum: ["info", "warn", "critical"], default: "warn" },
  title: { type: String, required: true },
  message: { type: String, required: true },
  status: { type: String, enum: ["open", "acknowledged", "resolved"], default: "open", index: true },
  occurrences: { type: Number, default: 1 },
  webhookDispatched: { type: Boolean, default: false },
  firstSeenAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now },
  acknowledgedAt: { type: Date, default: null },
  resolvedAt: { type: Date, default: null },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
});
AlertSchema.index({ ownerId: 1, nodeId: 1, code: 1, status: 1 });

module.exports = {
  User: mongoose.model("User", UserSchema),
  Session: mongoose.model("Session", SessionSchema),
  Node: mongoose.model("Node", NodeSchema),
  ApiToken: mongoose.model("ApiToken", ApiTokenSchema),
  PairingSession: mongoose.model("PairingSession", PairingSessionSchema),
  Alert: mongoose.model("Alert", AlertSchema)
};
