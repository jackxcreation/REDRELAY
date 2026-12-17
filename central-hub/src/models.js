"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

const UserSchema = new Schema({
  username: { type: String, required: true, unique: true, lowercase: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordSalt: { type: String, required: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ["user", "admin"], default: "user" },
  loginCount: { type: Number, default: 0 },
  lastLoginAt: { type: Date, default: null },
  lastLoginIp: { type: String, default: "" },
  passwordUpdatedAt: { type: Date, default: Date.now },
  cloudBootstrapKeyHash: { type: String, default: null, index: true, sparse: true },
  cloudBootstrapKeyHint: { type: String, default: "" },
  githubIntegration: {
    type: Schema.Types.Mixed,
    default: () => ({
      connected: false,
      authMethod: "",
      username: "",
      accountId: "",
      tokenEnc: null,
      repoOwner: "",
      repoName: "redrelay-cloud-runner",
      useAsBackup: false,
      autoRotate: true,
      minRuntimeMin: 45,
      maxRuntimeMin: 240,
      bridgeEnabled: false,
      bridgePolicy: "persistent_mongodb",
      bridgeMongoUriEnc: null,
      bridgeMongoHint: "",
      activeSlot: "a",
      activeNodeId: null,
      activeRunId: null,
      rotationCount: 0,
      lastLaunchedAt: null
    })
  },
  preferences: { type: Schema.Types.Mixed, default: () => ({ defaultConsistency: "strong" }) }
}, { timestamps: true });

const SessionSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  ip: { type: String, default: "" },
  userAgent: { type: String, default: "" },
  status: { type: String, enum: ["active", "revoked"], default: "active" },
  lastActiveAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });

const NodeSchema = new Schema({
  nodeId: { type: String, required: true, unique: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  deviceId: { type: String, required: true, index: true },
  nodeName: { type: String, required: true },
  nodeSecretHash: { type: String, required: true },
  masterPasswordHash: { type: String, unique: true, sparse: true },
  masterPasswordHint: { type: String, default: "" },
  dbMeta: {
    type: Schema.Types.Mixed,
    default: () => ({ "0": { name: "Default Primary", desc: "Main Redis database", color: "#00e599" } })
  },
  configSnapshot: {
    type: Schema.Types.Mixed,
    default: () => ({ maxmemory: "384mb", policy: "noeviction", powerOverride: "auto", privacy: { deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false } })
  },
  group: { type: String, default: "default", trim: true },
  tags: { type: [String], default: [] },
  maintenance: { type: Boolean, default: false },
  agentVersion: { type: String, default: "unknown" },
  runtimeType: { type: String, enum: ["termux", "pc", "render", "github", "cloud"], default: "termux" },
  isEphemeralSlot: { type: Boolean, default: false, index: true },
  cloudMeta: { type: Schema.Types.Mixed, default: null },
  alertConfig: {
    type: Schema.Types.Mixed,
    default: () => ({
      latencyP95Ms: 120, errorRatePct: 5, cpuPct: 85, memoryPct: 85,
      tempC: 44, batteryLowPct: 15, queueDepth: 64, webhookUrl: ""
    })
  },
  durabilityClass: { type: String, enum: ["persistent_disk", "hub_mirrored", "ephemeral"], default: "persistent_disk" },
  failover: {
    type: Schema.Types.Mixed,
    default: () => ({
      enabled: true,
      autoFailoverAfterSec: 30,
      snapshotIntervalMin: 15,
      preemptiveBatteryPct: 10,
      preferredBackupNodeIds: [],
      activeTargetNodeId: null,
      lastFailoverAt: null,
      lastFailoverReason: "",
      lastSnapshotAt: null,
      lastCompleteGenerationId: null,
      snapshotComplete: true,
      epoch: 1,
      failbackPending: false
    })
  },
  revoked: { type: Boolean, default: false },
  status: { type: String, enum: ["online", "offline"], default: "offline" },
  profile: { type: Schema.Types.Mixed, default: {} },
  lastTelemetry: { type: Schema.Types.Mixed, default: null },
  lastRedisSummary: { type: Schema.Types.Mixed, default: null },
  lastSeenAt: { type: Date, default: null },
  lastConnectedAt: { type: Date, default: null },
  lastDisconnectedAt: { type: Date, default: null },
  connectionCount: { type: Number, default: 0 }
}, { timestamps: true });
NodeSchema.index({ ownerId: 1, deviceId: 1 });

const DatabaseRecordSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, required: true, index: true },
  dbIndex: { type: Number, required: true, min: 0, max: 31 },
  name: { type: String, required: true, trim: true },
  desc: { type: String, default: "", trim: true },
  color: { type: String, default: "#00e599" },
  keyCount: { type: Number, default: 0 },
  expiringCount: { type: Number, default: 0 },
  lastSyncedAt: { type: Date, default: Date.now }
}, { timestamps: true });
DatabaseRecordSchema.index({ nodeId: 1, dbIndex: 1 }, { unique: true });

const ApiTokenSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true },
  tokenPrefix: { type: String, required: true },
  uriHint: { type: String, default: "" },
  defaultDb: { type: Number, default: 0 },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, required: true, index: true },
  migratedFromNodeIds: { type: [String], default: [] },
  name: { type: String, required: true },
  allowedDbs: { type: [Number], default: [0] },
  role: { type: String, enum: ["readwrite", "readonly"], default: "readwrite" },
  keyPrefix: { type: String, default: "" },
  rateLimitPerMin: { type: Number, default: 3000 },
  usageCount: { type: Number, default: 0 },
  revoked: { type: Boolean, default: false },
  revokedAt: { type: Date, default: null },
  lastUsedAt: { type: Date, default: null }
}, { timestamps: true });

const SystemConfigSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, default: null, index: true },
  scope: { type: String, enum: ["node_redis", "node_power", "node_privacy", "node_alerts", "node_fleet", "hub_account"], required: true },
  config: { type: Schema.Types.Mixed, default: {} },
  updatedBy: { type: String, default: "system" }
}, { timestamps: true });
SystemConfigSchema.index({ ownerId: 1, nodeId: 1, scope: 1 }, { unique: true });

const AuditLogSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", default: null },
  nodeId: { type: String, default: null },
  category: { type: String, enum: ["AUTH", "SESSION", "PASSWORD", "DB", "TOKEN", "DEVICE", "CONFIG", "CLI", "BACKUP", "SYSTEM"], default: "SYSTEM" },
  action: { type: String, required: true },
  level: { type: String, enum: ["info", "warn", "error"], default: "info" },
  actor: { type: String, default: "system" },
  ip: { type: String, default: "" },
  correlationId: { type: String, default: "" },
  message: { type: String, required: true },
  meta: { type: Schema.Types.Mixed, default: {} },
  timestamp: { type: Date, default: Date.now },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 90 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
});
AuditLogSchema.index({ ownerId: 1, timestamp: -1 });

const ErrorLogSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
  nodeId: { type: String, default: null, index: true },
  correlationId: { type: String, default: "" },
  source: { type: String, enum: ["hub", "gateway", "agent", "ws", "auth", "db"], default: "hub", index: true },
  statusCode: { type: Number, default: 500 },
  code: { type: String, default: "ERR_INTERNAL" },
  message: { type: String, required: true },
  path: { type: String, default: "" },
  method: { type: String, default: "" },
  ip: { type: String, default: "" },
  stack: { type: String, default: "" },
  resolved: { type: Boolean, default: false },
  timestamp: { type: Date, default: Date.now, index: true },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
});
ErrorLogSchema.index({ ownerId: 1, timestamp: -1 });

const PairingSessionSchema = new Schema({
  pairingId: { type: String, required: true, unique: true },
  pairCode: { type: String, required: true, unique: true },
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
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });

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
}, { timestamps: true });
AlertSchema.index({ ownerId: 1, nodeId: 1, code: 1, status: 1 });


const CloudCredentialSchema = new Schema({
  credId: { type: String, required: true, unique: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  provider: { type: String, enum: ["render", "docker", "github", "vps", "cloud"], default: "render" },
  serviceName: { type: String, required: true, trim: true },
  allowedServiceId: { type: String, default: "", trim: true },
  boundNodeId: { type: String, default: null, index: true },
  secretHash: { type: String, required: true, unique: true },
  secretHint: { type: String, required: true },
  pendingSecretHash: { type: String, default: null, index: true, sparse: true },
  pendingSecretHint: { type: String, default: "" },
  generation: { type: Number, default: 1 },
  status: { type: String, enum: ["active", "rotating", "revoked"], default: "active", index: true },
  expiresAt: { type: Date, default: null },
  lastUsedAt: { type: Date, default: null }
}, { timestamps: true });
CloudCredentialSchema.index({ ownerId: 1, provider: 1, status: 1 });

const NodeSnapshotSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  sourceNodeId: { type: String, required: true },
  generationId: { type: String, default: "legacy", index: true },
  dbIndex: { type: Number, required: true, min: 0, max: 31 },
  dbMeta: { type: Schema.Types.Mixed, default: null },
  keyCount: { type: Number, default: 0 },
  byteSize: { type: Number, default: 0 },
  chunkCount: { type: Number, default: 1 },
  complete: { type: Boolean, default: true },
  skippedCount: { type: Number, default: 0 },
  sha256: { type: String, default: "" },
  encryptedRecords: { type: String, default: "" },
  capturedAt: { type: Date, default: Date.now }
}, { timestamps: true });
NodeSnapshotSchema.index({ logicalNodeId: 1, dbIndex: 1 }, { unique: true });

const NodeSnapshotChunkSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  generationId: { type: String, required: true, index: true },
  dbIndex: { type: Number, required: true, min: 0, max: 31 },
  chunkIndex: { type: Number, required: true, min: 0 },
  keyCount: { type: Number, default: 0 },
  byteSize: { type: Number, default: 0 },
  sha256: { type: String, required: true },
  encryptedRecords: { type: String, required: true },
  capturedAt: { type: Date, default: Date.now }
}, { timestamps: true });
NodeSnapshotChunkSchema.index({ logicalNodeId: 1, generationId: 1, dbIndex: 1, chunkIndex: 1 }, { unique: true });

const DistributedLockSchema = new Schema({
  lockKey: { type: String, required: true, unique: true },
  ownerId: { type: String, default: "" },
  holderId: { type: String, required: true },
  reason: { type: String, default: "" },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });

const GithubWorkflowRunSchema = new Schema({
  workflowRunId: { type: String, required: true, unique: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  canonicalNodeId: { type: String, required: true, index: true },
  runnerNodeId: { type: String, default: "", index: true },
  githubRunId: { type: String, default: "" },
  runUrl: { type: String, default: "" },
  repo: { type: String, default: "" },
  workflow: { type: String, default: "" },
  profile: { type: String, default: "" },
  slotId: { type: String, default: "a" },
  reason: { type: String, default: "manual" },
  status: { type: String, enum: ["created", "dispatching", "dispatched", "queued", "running", "connected", "hydrating", "verified", "active", "rotating", "retired", "ended", "failed", "cancelled", "timed_out", "expired"], default: "dispatching", index: true },
  startedAt: { type: Date, default: Date.now, index: true },
  connectedAt: { type: Date, default: null },
  plannedEndsAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  keysSyncedIn: { type: Number, default: 0 },
  keysSyncedOut: { type: Number, default: 0 },
  lastKeysCount: { type: Number, default: 0 },
  ip: { type: String, default: "" },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
}, { timestamps: true });
GithubWorkflowRunSchema.index({ ownerId: 1, startedAt: -1 });

module.exports = {
  User: mongoose.model("User", UserSchema),
  Session: mongoose.model("Session", SessionSchema),
  Node: mongoose.model("Node", NodeSchema),
  DatabaseRecord: mongoose.model("DatabaseRecord", DatabaseRecordSchema),
  ApiToken: mongoose.model("ApiToken", ApiTokenSchema),
  SystemConfig: mongoose.model("SystemConfig", SystemConfigSchema),
  AuditLog: mongoose.model("AuditLog", AuditLogSchema),
  ErrorLog: mongoose.model("ErrorLog", ErrorLogSchema),
  PairingSession: mongoose.model("PairingSession", PairingSessionSchema),
  Alert: mongoose.model("Alert", AlertSchema),
  CloudCredential: mongoose.model("CloudCredential", CloudCredentialSchema),
  NodeSnapshot: mongoose.model("NodeSnapshot", NodeSnapshotSchema),
  NodeSnapshotChunk: mongoose.model("NodeSnapshotChunk", NodeSnapshotChunkSchema),
  DistributedLock: mongoose.model("DistributedLock", DistributedLockSchema),
  GithubWorkflowRun: mongoose.model("GithubWorkflowRun", GithubWorkflowRunSchema)
};
