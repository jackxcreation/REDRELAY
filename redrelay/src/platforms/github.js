"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const {
  DATA_DIR, RUNTIME_FILE, AGENT_VERSION,
  ensureDirs, loadConfig, saveConfig, writeJsonAtomic, validateHubUrl
} = require("../config");
const { initAudit, writeAudit, updateGuardPolicy } = require("../security");
const { RedisManager } = require("../redis-manager");
const { HubUplink } = require("../uplink");

function isGithubEnv(env) {
  const e = env || process.env;
  return Boolean(
    e.GITHUB_ACTIONS === "true" ||
    e.GITHUB_ACTIONS === "1" ||
    e.REDRELAY_FORCE_GITHUB === "1"
  );
}

function getGithubMetadata(env) {
  const e = env || process.env;
  const repo = String(e.GITHUB_REPOSITORY || "local/redrelay-gh").trim();
  const repoId = String(e.GITHUB_REPOSITORY_ID || repo).trim();
  const workflow = String(e.GITHUB_WORKFLOW || "RedRelay Cloud Runner").trim();
  const runId = String(e.GITHUB_RUN_ID || ("run_" + Date.now())).trim();
  const runNumber = Number(e.GITHUB_RUN_NUMBER || 1);
  const serverUrl = String(e.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "");
  const runUrl = repo.includes("/") && e.GITHUB_RUN_ID ? (serverUrl + "/" + repo + "/actions/runs/" + runId) : "";
  const slotId = String(e.REDRELAY_SLOT_ID || "primary").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  const serviceId = crypto.createHash("sha256").update(repoId + ":" + workflow + ":" + slotId).digest("hex").slice(0, 16);
  const serviceName = String(e.REDRELAY_NODE_NAME || ("GH-" + repo.split("/").pop() + (slotId !== "primary" ? "-" + slotId : ""))).slice(0, 48);
  const maxRuntimeMin = Math.max(5, Math.min(345, Number(e.REDRELAY_MAX_RUNTIME_MIN || 180)));
  const startedAtMs = Date.now();
  const endsAtIso = new Date(startedAtMs + maxRuntimeMin * 60000).toISOString();

  return {
    provider: "github",
    runtimeType: "github",
    serviceId,
    deviceId: "gh_" + serviceId,
    serviceName,
    repo,
    workflow,
    runId,
    runNumber,
    runUrl,
    slotId,
    targetLogicalNodeId: String(e.REDRELAY_TARGET_NODE_ID || "").trim(),
    maxRuntimeMin,
    startedAtMs,
    endsAt: endsAtIso
  };
}

function computeSafeGithubRedisMaxMemory(env) {
  const e = env || process.env;
  if (e.REDRELAY_MAX_MEMORY && /^\d+(mb|gb|m|g)$/i.test(String(e.REDRELAY_MAX_MEMORY).trim())) {
    return String(e.REDRELAY_MAX_MEMORY).trim().toLowerCase();
  }
  const totalMb = Math.round(os.totalmem() / 1048576);
  const capMb = Math.max(256, Math.min(4096, Math.floor(totalMb * 0.40)));
  return capMb + "mb";
}

function ensureGithubRedisBinary() {
  for (const bin of ["redis-server", "valkey-server"]) {
    const r = spawnSync("which", [bin], { encoding: "utf8", timeout: 2000 });
    if (r.status === 0 && r.stdout && r.stdout.trim()) return r.stdout.trim();
  }
  if (process.platform === "linux") {
    console.log("[RedRelay GitHub] Installing redis-server via apt-get...");
    spawnSync("sudo", ["apt-get", "update", "-qq"], { stdio: "inherit", timeout: 90000 });
    const inst = spawnSync("sudo", ["apt-get", "install", "-y", "-qq", "redis-server"], { stdio: "inherit", timeout: 120000 });
    if (inst.status === 0) {
      // Stop unauthenticated default systemd redis-server so only RedRelay's ACL-hardened Redis runs
      spawnSync("sudo", ["systemctl", "stop", "redis-server"], { stdio: "ignore", timeout: 10000 });
      spawnSync("sudo", ["systemctl", "disable", "redis-server"], { stdio: "ignore", timeout: 10000 });
      spawnSync("sudo", ["service", "redis-server", "stop"], { stdio: "ignore", timeout: 10000 });
      const check = spawnSync("which", ["redis-server"], { encoding: "utf8", timeout: 2000 });
      if (check.status === 0 && check.stdout && check.stdout.trim()) return check.stdout.trim();
    }
  }
  throw new Error("redis-server not found on GitHub runner and apt-get install failed.");
}

async function resolvePublicIpOnce() {
  try {
    const r = await fetch("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(3000) });
    if (r.ok) { const d = await r.json(); if (d && d.ip) return String(d.ip).trim(); }
  } catch {}
  return "github-runner";
}

function buildGithubProfile(meta, publicIp) {
  const cpus = os.cpus() || [];
  const totalRamMb = Math.round(os.totalmem() / 1048576);
  return {
    platformType: "github",
    runtimeType: "github",
    provider: "github",
    durabilityClass: "hub_mirrored",
    osFamily: "linux",
    osLabel: "GitHub Runner (" + os.platform() + " " + os.release() + ")",
    deviceName: meta.serviceName,
    brand: "GitHub Actions",
    model: meta.repo,
    region: "github-actions",
    repo: meta.repo,
    workflow: meta.workflow,
    runId: meta.runId,
    runUrl: meta.runUrl,
    publicIp,
    soc: (cpus[0] && cpus[0].model ? String(cpus[0].model).trim() : os.arch()).slice(0, 64),
    arch: process.arch,
    cpuCores: cpus.length || 2,
    totalRamMb,
    nodeVersion: process.version,
    agentVersion: AGENT_VERSION
  };
}

let prevGhCpu = null;
function readCpuUsage() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  let usagePct = null;
  if (prevGhCpu && total > prevGhCpu.total) {
    usagePct = Number(Math.max(0, Math.min(100, (((total - prevGhCpu.total) - (idle - prevGhCpu.idle)) / (total - prevGhCpu.total)) * 100)).toFixed(1));
  }
  prevGhCpu = { idle, total };
  const loads = os.loadavg();
  return { cores: cpus.length || 2, soc: (cpus[0] && cpus[0].model) || os.arch(), arch: process.arch, usagePct, load1m: Number((loads[0] || 0).toFixed(2)) };
}

let prevGhNet = null;
let ghNetBaseline = null;

function readLinuxNetMetrics() {
  let rx = 0, tx = 0;
  try {
    const raw = fs.readFileSync("/proc/net/dev", "utf8");
    for (const line of raw.split("\n").slice(2)) {
      const m = line.trim().match(/^([^:]+):\s*(.+)$/);
      if (!m) continue;
      const iface = m[1].trim();
      if (iface === "lo" || iface.startsWith("docker") || iface.startsWith("veth")) continue;
      const cols = m[2].trim().split(/\s+/);
      rx += Number(cols[0] || 0);
      tx += Number(cols[8] || 0);
    }
  } catch {}
  const now = Date.now();
  if (!ghNetBaseline && (rx > 0 || tx > 0)) ghNetBaseline = { rx, tx };
  let downloadBps = 0, uploadBps = 0;
  if (prevGhNet && now > prevGhNet.ts) {
    const dt = (now - prevGhNet.ts) / 1000;
    downloadBps = Math.max(0, Math.round((rx - prevGhNet.rx) / dt));
    uploadBps = Math.max(0, Math.round((tx - prevGhNet.tx) / dt));
  }
  prevGhNet = { rx, tx, ts: now };
  const sessionBytes = ghNetBaseline ? Math.max(0, (rx - ghNetBaseline.rx) + (tx - ghNetBaseline.tx)) : 0;
  return { speed: { downloadBps, uploadBps, totalBps: downloadBps + uploadBps }, sessionBytes };
}

function readLinuxStorageMetrics(dirPath) {
  let totalGb = null, usedGb = null, freeGb = null, usedPct = null, redisDataBytes = 0;
  try {
    const target = fs.existsSync(dirPath) ? dirPath : "/";
    const df = spawnSync("df", ["-Pk", target], { encoding: "utf8", timeout: 2000 });
    if (df.status === 0 && df.stdout) {
      const lines = df.stdout.trim().split("\n");
      if (lines.length >= 2) {
        const cols = lines[lines.length - 1].trim().split(/\s+/);
        const totKb = Number(cols[1] || 0), usedKb = Number(cols[2] || 0), availKb = Number(cols[3] || 0);
        if (totKb > 0) {
          totalGb = Number((totKb / 1048576).toFixed(1));
          usedGb = Number((usedKb / 1048576).toFixed(1));
          freeGb = Number((availKb / 1048576).toFixed(1));
          usedPct = Number(((usedKb / totKb) * 100).toFixed(1));
        }
      }
    }
  } catch {}
  try {
    if (fs.existsSync(dirPath)) {
      for (const name of fs.readdirSync(dirPath)) {
        try {
          const st = fs.statSync(path.join(dirPath, name));
          if (st.isFile()) redisDataBytes += st.size;
        } catch {}
      }
    }
  } catch {}
  return { mount: dirPath, totalGb, usedGb, freeGb, usedPct, redisDataBytes };
}

async function collectGithubTelemetry(meta, publicIp) {
  const totalBytes = os.totalmem(), freeBytes = os.freemem(), usedBytes = Math.max(0, totalBytes - freeBytes);
  const totalMb = Math.round(totalBytes / 1048576), usedMb = Math.round(usedBytes / 1048576);
  const remainingSec = Math.max(0, Math.round((new Date(meta.endsAt).getTime() - Date.now()) / 1000));
  const netM = readLinuxNetMetrics();
  const stoM = readLinuxStorageMetrics(DATA_DIR);
  return {
    timestamp: new Date().toISOString(),
    platformType: "github",
    runtimeType: "github",
    osFamily: "linux",
    uptimeSec: Math.floor(process.uptime()),
    osUptimeSec: Math.floor(os.uptime()),
    privacy: { deviceInfo: true, battery: false, network: true, networkDetails: true, gps: false },
    alerts: [],
    device: buildGithubProfile(meta, publicIp),
    cpu: readCpuUsage(),
    gpu: { model: "GitHub Virtual CPU", loadPct: null, telemetryAvailable: false },
    memory: { totalMb, usedMb, availableMb: Math.max(0, totalMb - usedMb), usedPct: Number(((usedMb / Math.max(1, totalMb)) * 100).toFixed(1)), nodeRssMb: Math.round(process.memoryUsage().rss / 1048576) },
    storage: stoM,
    battery: { enabled: false, redacted: true, percentage: null, charging: true, plugged: "CLOUD_AC", status: "GITHUB_RUNNER", health: "GOOD", tempC: null },
    temperature: { batteryC: null, cpuC: null, highestReliableC: null, zones: [] },
    network: { enabled: true, transport: "GitHub Actions", operator: meta.repo, ipAddress: publicIp, speed: netM.speed, dataUsedToday: { date: new Date().toISOString().slice(0, 10), termuxAgentTotalBytes: netM.sessionBytes, deviceTotalBytes: netM.sessionBytes } },
    gps: { enabled: false, available: false, latitude: null, longitude: null },
    cloud: {
      provider: "github",
      serviceId: meta.serviceId,
      serviceName: meta.serviceName,
      repo: meta.repo,
      workflow: meta.workflow,
      runId: meta.runId,
      runNumber: meta.runNumber,
      runUrl: meta.runUrl,
      slotId: meta.slotId,
      maxRuntimeMin: meta.maxRuntimeMin,
      endsAt: meta.endsAt,
      remainingSec,
      ip: publicIp
    }
  };
}

async function bootstrapGithubWithHub(hubUrl, cloudKey, meta, profile, initialTelemetry) {
  const endpoint = validateHubUrl(hubUrl) + "/api/cloud/bootstrap";
  let lastErr = null;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "RedRelay-GitHub-Agent/" + AGENT_VERSION },
        body: JSON.stringify({
          cloudKey,
          provider: "github",
          serviceId: meta.serviceId,
          serviceName: meta.serviceName,
          region: "github-actions",
          ip: profile.publicIp,
          repo: meta.repo,
          workflow: meta.workflow,
          runId: meta.runId,
          runUrl: meta.runUrl,
          slotId: meta.slotId,
          targetLogicalNodeId: meta.targetLogicalNodeId || null,
          maxRuntimeMin: meta.maxRuntimeMin,
          endsAt: meta.endsAt,
          profile,
          initialTelemetry
        }),
        signal: AbortSignal.timeout(45000)
      });
      const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
      if ([400, 401, 403].includes(res.status)) throw new Error(data.error || ("Bootstrap rejected: HTTP " + res.status));
      if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    } catch (err) {
      lastErr = err;
      if (/rejected|Invalid|required/i.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, Math.min(10000, attempt * 2000)));
    }
  }
  throw lastErr || new Error("Unable to reach Central Hub");
}

async function runStart(opts) {
  const o = opts || {};
  ensureDirs();
  const meta = getGithubMetadata(process.env);
  const publicIp = await resolvePublicIpOnce();
  const cloudKey = String(process.env.REDRELAY_CLOUD_KEY || "").trim();
  const hubUrl = validateHubUrl(o.hubUrl || process.env.REDRELAY_HUB_URL || "https://redrelay.onrender.com");

  if (!cloudKey) {
    console.error("[RedRelay GitHub] Missing REDRELAY_CLOUD_KEY secret.");
    process.exit(1);
  }

  const redisBin = ensureGithubRedisBinary();
  let cfg = loadConfig();
  cfg.hubUrl = hubUrl;
  cfg.deviceId = meta.deviceId;
  cfg.deviceName = meta.serviceName;
  cfg.runtimeType = "github";
  cfg.redisUseUnixSocket = true;
  cfg.redisBinaryPath = redisBin;
  cfg.redisMaxMemory = computeSafeGithubRedisMaxMemory(process.env);
  cfg.cloudMeta = {
    provider: "github",
    serviceId: meta.serviceId,
    serviceName: meta.serviceName,
    repo: meta.repo,
    workflow: meta.workflow,
    runId: meta.runId,
    runUrl: meta.runUrl,
    slotId: meta.slotId,
    maxRuntimeMin: meta.maxRuntimeMin,
    endsAt: meta.endsAt,
    ip: publicIp
  };

  const profile = buildGithubProfile(meta, publicIp);
  const initTel = await collectGithubTelemetry(meta, publicIp);

  console.log("[RedRelay GitHub] Bootstrapping runner " + meta.runId + " (" + meta.maxRuntimeMin + "m budget) -> " + hubUrl);
  const boot = await bootstrapGithubWithHub(hubUrl, cloudKey, meta, profile, initTel);
  cfg.linked = true;
  cfg.nodeId = boot.nodeId;
  cfg.nodeSecret = boot.nodeSecret;
  cfg.ownerUsername = boot.ownerUsername;
  cfg.wsUrl = boot.wsUrl;
  cfg.deviceName = boot.nodeName || meta.serviceName;
  saveConfig(cfg);

  let uplink = null;
  let shuttingDown = false;
  initAudit((line) => { if (uplink) uplink.pushAuditLine(line); });
  updateGuardPolicy("performance", null, "performance", 95);

  const redisMgr = new RedisManager(cfg);
  await redisMgr.startServer();
  // v6.1: Confirm local Redis answers PING before connecting uplink to Hub
  for (let rTry = 0; rTry < 10; rTry++) {
    if (await redisMgr.isLocalPingOk().catch(() => false)) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  writeAudit("[GITHUB_BOOT] Redis UP (maxmemory=" + cfg.redisMaxMemory + ", budget=" + meta.maxRuntimeMin + "m, run=" + meta.runId + ")");

  uplink = new HubUplink(cfg, redisMgr, (st) => {
    writeJsonAtomic(RUNTIME_FILE, { pid: process.pid, runtimeType: "github", nodeId: cfg.nodeId, uplink: st, endsAt: meta.endsAt, updatedAt: new Date().toISOString() }, 0o600);
    if (!shuttingDown && (!cfg.linked || (st && st.lastError && /code 4410|revoked|unlinked/i.test(String(st.lastError))))) {
      gracefulStop("HUB_REVOKED_OR_REPLACED");
    }
  });
  uplink.customProfileProvider = async () => buildGithubProfile(meta, publicIp);
  uplink.customTelemetryProvider = async () => collectGithubTelemetry(meta, publicIp);

  // Allow Hub to instruct clean exit once Blue-Green replacement is live!
  const origHandleMsg = uplink.handleHubMessage.bind(uplink);
  uplink.handleHubMessage = async (msg) => {
    if (msg && msg.type === "control" && msg.action === "github_retire") {
      writeAudit("[GITHUB_RETIRE] Replacement runner is live — draining & exiting cleanly (exit 0).");
      if (msg.reqId) {
        uplink.sendJson({ type: "response", reqId: msg.reqId, ok: true, data: { retiring: true } });
      }
      setTimeout(() => gracefulStop("HUB_BLUE_GREEN_RETIRE"), 600);
      return;
    }
    return origHandleMsg(msg);
  };
  uplink.start();

  console.log("[RedRelay GitHub] LIVE! Node=" + cfg.nodeId + " | Planned end=" + meta.endsAt);

  let rotationNotified = false;
  const totalBudgetMs = meta.maxRuntimeMin * 60000;
  const leadMs = Math.min(3 * 60000, Math.floor(totalBudgetMs * 0.25));

  const rotationTimer = setTimeout(() => {
    if (shuttingDown || rotationNotified) return;
    rotationNotified = true;
    writeAudit("[GITHUB_ROTATE] Approaching planned runtime end — notifying Hub for Blue-Green overlap...");
    if (uplink && uplink.connected) {
      uplink.sendJson({
        type: "github_rotation_imminent",
        nodeId: cfg.nodeId,
        runId: meta.runId,
        slotId: meta.slotId,
        remainingSec: Math.round(leadMs / 1000)
      });
    }
  }, Math.max(10000, totalBudgetMs - leadMs));

  const hardStopTimer = setTimeout(() => {
    gracefulStop("PLANNED_RUNTIME_COMPLETE");
  }, totalBudgetMs);

  const wdTimer = setInterval(async () => {
    if (shuttingDown) return;
    if (!(await redisMgr.isLocalPingOk())) {
      writeAudit("[GITHUB_WATCHDOG] Local Redis down — restarting...");
      await redisMgr.startServer().catch(() => {});
    }
  }, 15000);

  async function gracefulStop(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(rotationTimer);
    clearTimeout(hardStopTimer);
    clearInterval(wdTimer);
    console.log("[RedRelay GitHub] Clean shutdown (" + reason + ")...");
    writeAudit("[GITHUB_STOP] Clean exit: " + reason);
    if (uplink) {
      try { uplink.sendJson({ type: "github_clean_exit", nodeId: cfg.nodeId, reason }); } catch {}
      await new Promise((r) => setTimeout(r, 300));
      uplink.stop();
    }
    await redisMgr.stopServer().catch(() => {});
    process.exit(0);
  }

  process.on("SIGTERM", () => gracefulStop("SIGTERM"));
  process.on("SIGINT", () => gracefulStop("SIGINT"));
}

module.exports = {
  isGithubEnv,
  getGithubMetadata,
  computeSafeGithubRedisMaxMemory,
  buildGithubProfile,
  runStart
};


