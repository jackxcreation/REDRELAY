"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

const UserSchema = new Schema({
  username: { type: String, required: true, unique: true, lowercase: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  emailVerified: { type: Boolean, default: false },
  emailVerifiedAt: { type: Date, default: null },
  emailVerification: { type: Schema.Types.Mixed, default: () => ({}) },
  passwordSalt: { type: String, required: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ["user", "admin"], default: "user" },
  suspended: { type: Boolean, default: false, index: true },
  suspendedReason: { type: String, default: "" },
  suspendedAt: { type: Date, default: null },
  loginCount: { type: Number, default: 0 },
  lastLoginAt: { type: Date, default: null },
  lastLoginIp: { type: String, default: "" },
  passwordUpdatedAt: { type: Date, default: Date.now },
  legalAcceptedAt: { type: Date, default: null },
  legalVersion: { type: String, default: "" },
  passwordReset: { type: Schema.Types.Mixed, default: () => ({}) },
  cloudBootstrapKeyHash: { type: String, default: null, index: true, sparse: true },
  cloudBootstrapKeyHint: { type: String, default: "" },
  userStorage: {
    type: Schema.Types.Mixed,
    default: () => ({
      enabled: false,
      backupEnabled: false,
      backupProvider: "none",
      mongoUriEnc: null,
      mongoHint: "",
      tursoUrl: "",
      tursoAuthTokenEnc: null,
      maskedHost: "",
      useForSnapshots: true,
      useForBridge: true,
      verifiedAt: null
    })
  },
  githubAuth: {
    type: Schema.Types.Mixed,
    default: () => ({
      connected: false,
      githubId: "",
      username: "",
      email: "",
      avatarUrl: "",
      connectedAt: null,
      lastLoginAt: null
    })
  },
  githubIntegration: {
    type: Schema.Types.Mixed,
    default: () => ({
      connected: false,
      authConnected: false,
      workflowAuthorized: false,
      oauthScopes: "",
      disclaimerAcceptedAt: null,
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
      workflowTemplateVersion: 0,
      workflowTemplatePkgVersion: "",
      rotationCount: 0,
      lastLaunchedAt: null,
      paused: false,
      preferredProfile: "auto",
      runnerMemoryOverride: "",
      rotationLeadSec: 180,
      alertOnFailure: true,
      autoCleanupFailedRuns: false,
      backupOnlyMode: true,
      autoStopOnPrimaryReturn: true,
      dailyRunLimit: 3,
      maxBackupWindowMin: 60,
      runnerTarget: "ubuntu-latest",
      scheduledWindows: []
    })
  },
  // Render Connect (API-key provisioned cloud node). Shape:
  // { connected, apiKeyEnc, apiKeyHint, workspaceId, workspaceName, serviceId,
  //   serviceName, serviceUrl, region, plan, credId, lastDeployId, connectedAt }
  // apiKeyEnc is AES-GCM encrypted (utils/crypto); never sent to the frontend.
  renderIntegration: { type: Schema.Types.Mixed, default: () => ({ connected: false }) },
  profileMeta: { type: Schema.Types.Mixed, default: () => ({}) },
  integrations: { type: Schema.Types.Mixed, default: () => ({}) },
  preferences: { type: Schema.Types.Mixed, default: () => ({ defaultConsistency: "strong" }) },
  // Per-user quota overrides set from the Founder Vault (Phase 2A). Absent key = global default.
  // Shape: { maxNodes?: int, maxTokens?: int, rateLimitPerMin?: int } (validated on write).
  quotas: { type: Schema.Types.Mixed, default: () => ({}) }
}, { timestamps: true });
UserSchema.index({ "githubAuth.githubId": 1 }, { sparse: true });
UserSchema.index({ "githubIntegration.accountId": 1 }, { sparse: true });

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
  deviceFingerprint: { type: String, default: "" },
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
  appVersion: { type: String, default: "" },
  appVersionCode: { type: Number, default: 0 },
  deviceMeta: { type: Schema.Types.Mixed, default: null },
  runtimeType: { type: String, enum: ["termux", "android_app", "pc", "render", "github", "cloud"], default: "termux" },
  clientOrigin: { type: String, enum: ["android_app", "termux_cli", "pc_cli", "render_cloud", "github_runner", "unknown"], default: "unknown" },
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
      lastSnapshotState: "missing_snapshot",
      snapshotComplete: false,
      configuredDbCount: 32,
      epoch: 1,
      writeFenced: false,
      fencedEpoch: 0,
      fencedServerConfirmed: false,
      fencedAt: null,
      failbackPending: false
    })
  },
  revoked: { type: Boolean, default: false },
  meshPubKey: { type: String, default: "" },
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
NodeSchema.index(
  { ownerId: 1, deviceFingerprint: 1 },
  { partialFilterExpression: { deviceFingerprint: { $gt: "" } } }
);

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
  relayPolicy: { type: String, enum: ["auto", "official_only", "strict_two_hop"], default: "auto" },
  allowedContinents: { type: [String], default: [] },
  allowedCountries: { type: [String], default: [] },
  usageCount: { type: Number, default: 0 },
  paused: { type: Boolean, default: false },
  expiresAt: { type: Date, default: null },
  allowedIps: { type: [String], default: [] },
  description: { type: String, default: "" },
  tags: { type: [String], default: [] },
  rotatedCount: { type: Number, default: 0 },
  lastRotatedAt: { type: Date, default: null },
  lastIp: { type: String, default: "" },
  revoked: { type: Boolean, default: false },
  revokedAt: { type: Date, default: null },
  lastUsedAt: { type: Date, default: null }
}, { timestamps: true });

const SystemConfigSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, default: null, index: true },
  scope: { type: String, enum: ["node_redis", "node_power", "node_privacy", "node_alerts", "node_fleet", "node_settings", "backup_policy", "cli_snippets", "browser_bookmarks", "token_presets", "node_ip_firewall", "overview_prefs", "profile_hub", "hub_account", "runtime_config", "federation_identity"], required: true },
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
  expiresAt: { type: Date, default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
});
ErrorLogSchema.index({ ownerId: 1, timestamp: -1 });

const PairingSessionSchema = new Schema({
  pairingId: { type: String, required: true, unique: true },
  pairCode: { type: String, required: true, unique: true },
  pollSecretHash: { type: String, required: true },
  deviceId: { type: String, required: true },
  deviceFingerprint: { type: String, default: "" },
  deviceName: { type: String, required: true },
  profile: { type: Schema.Types.Mixed, default: {} },
  initialTelemetry: { type: Schema.Types.Mixed, default: null },
  status: { type: String, enum: ["pending", "approving", "approved", "deferred", "rejected"], default: "pending" },
  approvedNodeId: { type: String, default: null },
  approvedNodeName: { type: String, default: null },
  approvedOwnerUsername: { type: String, default: null },
  approvedNodeSecretEnc: { type: String, default: null },
  approvedReclaimed: { type: Boolean, default: false },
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
// v3.7 P0: Generation-scoped immutable snapshots so a new capture NEVER overwrites the last-known-good generation!
NodeSnapshotSchema.index({ logicalNodeId: 1, generationId: 1, dbIndex: 1 }, { unique: true });
NodeSnapshotSchema.index({ ownerId: 1, logicalNodeId: 1, generationId: 1 });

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
NodeSnapshotChunkSchema.index({ capturedAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

const NodeSnapshotManifestSchema = new Schema({
  generationId: { type: String, required: true, unique: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  sourceNodeId: { type: String, required: true },
  epoch: { type: Number, default: 1 },
  sourceRunId: { type: String, default: "" },
  startedAt: { type: Date, required: true },
  completedAt: { type: Date, default: null },
  databaseCoverage: { type: [Number], default: [] },
  configuredDbCount: { type: Number, default: 32 },
  isCluster: { type: Boolean, default: false },
  consistencyMode: { type: String, enum: ["scan_non_atomic", "fenced_scan", "rdb_snapshot", "cluster_partial_shard_unsupported"], default: "scan_non_atomic" },
  clusterMasterCount: { type: Number, default: 1 },
  concurrentMutationsDetected: { type: Boolean, default: false },
  expectedChunkCount: { type: Number, default: 0 },
  storedChunkCount: { type: Number, default: 0 },
  chunkChecksums: { type: [String], default: [] },
  aggregateSha256: { type: String, default: "" },
  totalRecordCount: { type: Number, default: 0 },
  totalBytes: { type: Number, default: 0 },
  skippedRecords: { type: Number, default: 0 },
  state: {
    type: String,
    enum: ["in_progress", "complete_verified_snapshot", "verified_empty_snapshot", "inconsistent_concurrent_snapshot", "incomplete_snapshot", "corrupt_snapshot", "restore_failed"],
    default: "in_progress",
    index: true
  }
}, { timestamps: true });
NodeSnapshotManifestSchema.index({ ownerId: 1, logicalNodeId: 1, createdAt: -1 });
NodeSnapshotManifestSchema.index({ startedAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

const BridgeStateSchema = new Schema({
  ownerId: { type: String, required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  mode: { type: String, enum: ["separate_mongodb", "memory_only", "disabled"], default: "separate_mongodb" },
  policy: { type: String, enum: ["persistent_mongodb", "memory_only", "disabled"], default: "persistent_mongodb" },
  durable: { type: Boolean, default: true },
  status: { type: String, enum: ["active", "flushing_p1", "flushing_p2", "switching", "completed", "aborted"], default: "active", index: true },
  nextSeq: { type: Number, default: 0 },
  highWater1: { type: Number, default: 0 },
  highWater2: { type: Number, default: 0 },
  flushedSeq: { type: Number, default: 0 },
  checkpointSeq: { type: Number, default: 0 },
  pendingCount: { type: Number, default: 0 },
  pendingBytes: { type: Number, default: 0 },
  opsServed: { type: Number, default: 0 },
  reason: { type: String, default: "changeover" },
  targetNodeId: { type: String, default: "" },
  hubHolderId: { type: String, default: "" },
  startedAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { timestamps: true });
BridgeStateSchema.index({ ownerId: 1, logicalNodeId: 1 }, { unique: true });

const BridgeOpLogSchema = new Schema({
  opId: { type: String, required: true, unique: true },
  ownerId: { type: String, required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  seq: { type: Number, required: true },
  db: { type: Number, required: true, min: 0, max: 127 },
  key: { type: String, default: "" },
  opType: { type: String, required: true },
  cmd: { type: [Schema.Types.Mixed], default: [] },
  payloadBytes: { type: Number, default: 0 },
  expiresAt: { type: Date, default: null },
  state: { type: String, enum: ["pending", "replaying", "applied", "aborted", "failed", "dlq"], default: "pending", index: true },
  replayedAt: { type: Date, default: null },
  attempts: { type: Number, default: 0 },
  lastError: { type: String, default: "" }
}, { timestamps: true });
BridgeOpLogSchema.index({ ownerId: 1, logicalNodeId: 1, seq: 1 }, { unique: true });
BridgeOpLogSchema.index({ ownerId: 1, logicalNodeId: 1, state: 1, seq: 1 });

const BridgeDeadLetterSchema = new Schema({
  opId: { type: String, required: true, index: true },
  ownerId: { type: String, required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  seq: { type: Number, default: 0 },
  db: { type: Number, default: 0 },
  key: { type: String, default: "" },
  cmd: { type: [Schema.Types.Mixed], default: [] },
  reason: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  failedAt: { type: Date, default: Date.now }
}, { timestamps: true });

const BridgeAppliedOpSchema = new Schema({
  opId: { type: String, required: true, unique: true },
  ownerId: { type: String, required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  targetNodeId: { type: String, default: "" },
  seq: { type: Number, default: 0 },
  opType: { type: String, default: "" },
  appliedAt: { type: Date, default: Date.now },
  markerExpiresAt: { type: Date, default: null },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
}, { timestamps: true });
BridgeAppliedOpSchema.index({ ownerId: 1, logicalNodeId: 1, seq: 1 });

const HubInstanceLeaseSchema = new Schema({
  leaseKey: { type: String, required: true, unique: true },
  holderId: { type: String, required: true },
  leaseEpoch: { type: Number, default: 1 },
  pid: { type: Number, default: 0 },
  hostname: { type: String, default: "" },
  startedAt: { type: Date, default: Date.now },
  renewedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true }
});

const IdempotencyRecordSchema = new Schema({
  scopeKey: { type: String, required: true, unique: true },
  payloadHash: { type: String, required: true },
  status: { type: String, enum: ["in_flight", "done", "ambiguous"], default: "in_flight" },
  body: { type: Schema.Types.Mixed, default: null },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });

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
  status: { type: String, enum: ["created", "dispatching", "dispatched", "queued", "running", "connected", "hydrating", "verified", "active", "rotating", "disconnected", "termination_pending", "termination_confirmed", "fenced", "retired", "ended", "failed", "cancelled", "timed_out", "expired"], default: "dispatching", index: true },
  startedAt: { type: Date, default: Date.now, index: true },
  connectedAt: { type: Date, default: null },
  disconnectedAt: { type: Date, default: null },
  terminationConfirmed: { type: Boolean, default: false },
  terminationConfirmedAt: { type: Date, default: null },
  terminationSource: { type: String, default: "" },
  plannedEndsAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  keysSyncedIn: { type: Number, default: 0 },
  keysSyncedOut: { type: Number, default: 0 },
  lastKeysCount: { type: Number, default: 0 },
  conclusion: { type: String, default: "" },
  errorMessage: { type: String, default: "" },
  cancelledBy: { type: String, default: "" },
  jobsSummary: { type: Schema.Types.Mixed, default: null },
  ip: { type: String, default: "" },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
}, { timestamps: true });
GithubWorkflowRunSchema.index({ ownerId: 1, startedAt: -1 });

const SupportTicketSchema = new Schema({
  ticketCode: { type: String, required: true, unique: true, index: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  username: { type: String, required: true, index: true },
  email: { type: String, default: "" },
  category: { type: String, enum: ["bug", "collaboration", "meeting", "suggestion", "support"], default: "support", index: true },
  priority: { type: String, enum: ["low", "normal", "high", "urgent"], default: "normal" },
  status: { type: String, enum: ["open", "in_progress", "replied", "resolved", "closed"], default: "open", index: true },
  subject: { type: String, required: true },
  message: { type: String, required: true },
  contactHandle: { type: Schema.Types.Mixed, default: () => ({}) },
  context: { type: Schema.Types.Mixed, default: () => ({}) },
  attachments: [{
    attId: { type: String, required: true },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    kind: { type: String, enum: ["image", "video", "log"], default: "image" },
    sizeBytes: { type: Number, default: 0 },
    data: { type: Buffer }
  }],
  messages: [{
    msgId: { type: String, required: true },
    senderRole: { type: String, enum: ["user", "admin"], required: true },
    senderName: { type: String, required: true },
    text: { type: String, required: true },
    deliveryChannels: { type: [String], default: ["hub"] },
    createdAt: { type: Date, default: Date.now }
  }],
  unreadByUser: { type: Boolean, default: false, index: true },
  unreadByAdmin: { type: Boolean, default: true, index: true },
  lastActivityAt: { type: Date, default: Date.now, index: true },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });

const SponsorTipSchema = new Schema({
  tipCode: { type: String, required: true, unique: true, index: true },
  channel: { type: String, enum: ["upi", "paypal", "bmc", "other"], default: "upi" },
  amount: { type: Number, required: true },
  currency: { type: String, default: "INR" },
  utr: { type: String, default: "", index: true },
  supporterName: { type: String, default: "" },
  note: { type: String, default: "" },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", default: null },
  username: { type: String, default: "" },
  ipHash: { type: String, default: "" },
  status: { type: String, enum: ["pending", "verified", "rejected"], default: "pending", index: true }
}, { timestamps: true });


const PlatformSettingSchema = new Schema({
  key: { type: String, required: true, unique: true, index: true },
  value: { type: Schema.Types.Mixed, default: () => ({}) },
  updatedBy: { type: String, default: "system" }
}, { timestamps: true });

const AdminVaultSessionSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true, index: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  username: { type: String, required: true },
  mainSessionId: { type: Schema.Types.ObjectId, ref: "Session", required: true, index: true },
  csrfNonce: { type: String, required: true },
  ip: { type: String, default: "" },
  uaHash: { type: String, default: "" },
  userAgent: { type: String, default: "" },
  lastActiveAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  absoluteExpiresAt: { type: Date, required: true }
}, { timestamps: true });

// DB Registry: a DB is its own entity, assignable to any node. logicalIndex
// is the Redis DB number (0-31) it occupies on its assigned node; several
// entities may share a logicalIndex on different nodes. metadata carries
// originNodeId / routedFromNodeIds so existing token URIs keep routing to
// the DB after a live switch or node deletion.
const DbRegistrySchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 64 },
  logicalIndex: { type: Number, required: true, min: 0, max: 31 },
  assignedNodeId: { type: String, default: null, index: true },
  status: { type: String, enum: ["active", "transferring", "scheduled", "unassigned"], default: "unassigned", index: true },
  keyCount: { type: Number, default: 0 },
  metadata: { type: Schema.Types.Mixed, default: () => ({}) }
}, { timestamps: true });
DbRegistrySchema.index({ ownerId: 1, name: 1 }, { unique: true });
DbRegistrySchema.index({ ownerId: 1, logicalIndex: 1 });
DbRegistrySchema.index({ ownerId: 1, assignedNodeId: 1, logicalIndex: 1 });

const DbSwitchScheduleSchema = new Schema({
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  dbIds: { type: [String], default: [] },
  dbNames: { type: [String], default: [] },
  fromNodeId: { type: String, default: null },
  toNodeId: { type: String, required: true },
  runAt: { type: Date, required: true },
  status: { type: String, enum: ["pending", "running", "done", "failed", "cancelled"], default: "pending", index: true },
  result: { type: Schema.Types.Mixed, default: null },
  error: { type: String, default: null },
  createdBy: { type: String, default: "user" }
}, { timestamps: true });
DbSwitchScheduleSchema.index({ status: 1, runAt: 1 });
DbSwitchScheduleSchema.index({ ownerId: 1, createdAt: -1 });

// Smart Hybrid Routing (Phase 1): registered SDK direct-accept endpoints and
// short-lived Ed25519-authorized direct peer sessions.
const DirectPeerEndpointSchema = new Schema({
  endpointId: { type: String, required: true, unique: true, index: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  tokenId: { type: String, default: "", index: true },
  hostname: { type: String, required: true, lowercase: true, trim: true },
  acceptUrl: { type: String, required: true, trim: true },
  port: { type: Number, default: 443 },
  path: { type: String, default: "/redrelay-peer" },
  dnsTxtRequired: { type: Boolean, default: false },
  dnsTxtVerified: { type: Boolean, default: false },
  dnsTxtToken: { type: String, default: "" },
  dnsTxtVerifiedAt: { type: Date, default: null },
  status: { type: String, enum: ["pending", "verified", "disabled", "revoked"], default: "pending", index: true },
  lastRegisteredAt: { type: Date, default: Date.now },
  lastError: { type: String, default: "" },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), index: { expireAfterSeconds: 0 } }
}, { timestamps: true });
DirectPeerEndpointSchema.index({ ownerId: 1, hostname: 1 });

const DirectPeerSessionSchema = new Schema({
  peerSessionId: { type: String, required: true, unique: true, index: true },
  jti: { type: String, required: true, unique: true, index: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  tokenId: { type: String, default: "", index: true },
  logicalNodeId: { type: String, required: true, index: true },
  activeNodeId: { type: String, required: true, index: true },
  endpointId: { type: String, required: true, index: true },
  acceptUrl: { type: String, required: true },
  allowedDbs: { type: [Number], default: [0] },
  role: { type: String, enum: ["readwrite", "readonly"], default: "readwrite" },
  keyPrefix: { type: String, default: "" },
  rateLimitPerMin: { type: Number, default: 3000 },
  fencingEpoch: { type: Number, default: 1 },
  status: { type: String, enum: ["issued", "connecting", "active", "revoked", "expired", "closed"], default: "issued", index: true },
  issuedAt: { type: Date, default: Date.now },
  connectedAt: { type: Date, default: null },
  closedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
  revokeReason: { type: String, default: "" },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });
DirectPeerSessionSchema.index({ activeNodeId: 1, status: 1 });
DirectPeerSessionSchema.index({ logicalNodeId: 1, status: 1 });
DirectPeerSessionSchema.index({ tokenId: 1, status: 1 });

const RegionalRelaySchema = new Schema({
  relayId: { type: String, required: true, unique: true, index: true },
  name: { type: String, default: "" },
  type: { type: String, enum: ["official", "community"], default: "community", index: true },
  ownerId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
  deviceId: { type: String, default: "" },
  region: { type: String, default: "global", lowercase: true, trim: true, index: true },
  regionCode: { type: String, default: "", lowercase: true, trim: true, index: true },
  continent: { type: String, default: "", uppercase: true, trim: true, index: true },
  country: { type: String, default: "", lowercase: true, trim: true, index: true },
  geoState: { type: String, default: "", lowercase: true, trim: true },
  lat: { type: Number, default: null },
  lon: { type: Number, default: null },
  baselineRttMs: { type: Number, default: null },
  jitterMs: { type: Number, default: 0 },
  endpoints: {
    type: Schema.Types.Mixed,
    default: () => ({ wss: "", ipv6: "", webrtc: false, lan: "" })
  },
  state: { type: String, enum: ["ACTIVE", "DRAINING", "COOLDOWN", "QUARANTINED"], default: "COOLDOWN", index: true },
  approved: { type: Boolean, default: false, index: true },
  revoked: { type: Boolean, default: false, index: true },
  revokedAt: { type: Date, default: null },
  capacity: { type: Number, default: 50, min: 1, max: 5000 },
  activeTunnels: { type: Number, default: 0, min: 0 },
  trustScore: { type: Number, default: 100, min: 0, max: 100 },
  violationCount: { type: Number, default: 0, min: 0 },
  dropRatePct: { type: Number, default: 0, min: 0, max: 100 },
  rttAvgMs: { type: Number, default: null },
  natType: { type: String, default: "UNKNOWN" },
  platform: { type: String, enum: ["vps", "pc", "android", "cloud", "unknown"], default: "unknown" },
  authSecretHash: { type: String, default: "" },
  publicKey: { type: String, default: "" },
  lastHeartbeatAt: { type: Date, default: null },
  quarantinedAt: { type: Date, default: null },
  quarantineReason: { type: String, default: "" },
  dailyBytesRelayed: { type: Number, default: 0 },
  dailyDataCapMb: { type: Number, default: 500 }
}, { timestamps: true });
RegionalRelaySchema.index({ state: 1, type: 1, region: 1 });

const ExternalBackupTargetSchema = new Schema({
  id: { type: String, required: true, unique: true, index: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  nodeId: { type: String, default: null, index: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  provider: { type: String, enum: ["supabase", "turso", "mongodb"], required: true, index: true },
  authMode: { type: String, enum: ["oauth", "token", "uri"], required: true },
  isDefault: { type: Boolean, default: false, index: true },
  priority: { type: Number, default: 100, min: 1, max: 10000 },
  enabled: { type: Boolean, default: true, index: true },
  mirrorAllBackups: { type: Boolean, default: false },
  scheduleIntervalMinutes: { type: Number, enum: [0, 60, 360, 1440], default: 0 },
  displaySummary: { type: String, default: "", maxlength: 180 },
  encryptedCredentials: { type: String, required: true },
  lastBackupAt: { type: Date, default: null },
  lastStatus: { type: String, enum: ["ok", "failover_ok", "failed", "never"], default: "never" },
  lastError: { type: String, default: "", maxlength: 400 },
  lastSnapshotBytes: { type: Number, default: 0, min: 0 }
}, { timestamps: true });
ExternalBackupTargetSchema.index({ userId: 1, isDefault: 1, priority: 1 });

module.exports = {
  SponsorTip: mongoose.model("SponsorTip", SponsorTipSchema),
  User: mongoose.model("User", UserSchema),
  SupportTicket: mongoose.model("SupportTicket", SupportTicketSchema),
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
  NodeSnapshotManifest: mongoose.model("NodeSnapshotManifest", NodeSnapshotManifestSchema),
  BridgeState: mongoose.model("BridgeState", BridgeStateSchema),
  BridgeOpLog: mongoose.model("BridgeOpLog", BridgeOpLogSchema),
  BridgeDeadLetter: mongoose.model("BridgeDeadLetter", BridgeDeadLetterSchema),
  BridgeAppliedOp: mongoose.model("BridgeAppliedOp", BridgeAppliedOpSchema),
  HubInstanceLease: mongoose.model("HubInstanceLease", HubInstanceLeaseSchema),
  IdempotencyRecord: mongoose.model("IdempotencyRecord", IdempotencyRecordSchema),
  DistributedLock: mongoose.model("DistributedLock", DistributedLockSchema),
  GithubWorkflowRun: mongoose.model("GithubWorkflowRun", GithubWorkflowRunSchema),
  PlatformSetting: mongoose.model("PlatformSetting", PlatformSettingSchema),
  AdminVaultSession: mongoose.model("AdminVaultSession", AdminVaultSessionSchema),
  DbRegistry: mongoose.model("DbRegistry", DbRegistrySchema),
  DbSwitchSchedule: mongoose.model("DbSwitchSchedule", DbSwitchScheduleSchema),
  DirectPeerEndpoint: mongoose.model("DirectPeerEndpoint", DirectPeerEndpointSchema),
  DirectPeerSession: mongoose.model("DirectPeerSession", DirectPeerSessionSchema),
  RegionalRelay: mongoose.model("RegionalRelay", RegionalRelaySchema),
  ExternalBackupTarget: mongoose.model("ExternalBackupTarget", ExternalBackupTargetSchema),
  MobileAppDevice: mongoose.model("MobileAppDevice", new Schema({
    ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    username: { type: String, default: "", index: true },
    deviceId: { type: String, required: true, index: true },
    platform: { type: String, default: "android_app" },
    deviceModel: { type: String, default: "Android Device" },
    osVersion: { type: String, default: "Android" },
    appVersion: { type: String, default: "3.2.7" },
    operatingMode: { type: String, default: "edge_and_controller" },
    linkedNodeId: { type: String, default: null },
    edgeRunning: { type: Boolean, default: false },
    batteryPct: { type: Number, default: null },
    lastIp: { type: String, default: "" },
    wsConnected: { type: Boolean, default: false, index: true },
    connectionCount: { type: Number, default: 0 },
    lastConnectedAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: Date.now, index: true },
    locked: { type: Boolean, default: false, index: true },
    lockTitle: { type: String, default: "" },
    lockReason: { type: String, default: "" },
    lockUntil: { type: Date, default: null },
    banned: { type: Boolean, default: false, index: true },
    banReason: { type: String, default: "" },
    maintenance: { type: Schema.Types.Mixed, default: () => ({ enabled: false, mode: "banner", title: "Scheduled Maintenance", message: "", startsAt: null, endsAt: null }) },
    features: { type: Schema.Types.Mixed, default: () => ({ disableLocalEdge: false, disableRemoteCli: false, disableDbSwitch: false, readOnlyMode: false }) },
    pendingAlerts: { type: [Schema.Types.Mixed], default: [] }
  }, { timestamps: true }).index({ ownerId: 1, deviceId: 1 }, { unique: true }))
};


