"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const {
  APP_DIR, DATA_DIR, RUNTIME_FILE, AGENT_VERSION,
  ensureDirs, loadConfig, saveConfig, writeJsonAtomic, validateHubUrl
} = require("../config");
const { initAudit, getAuditRing, writeAudit, updateGuardPolicy } = require("../security");
const { RedisManager } = require("../redis-manager");
const { HubUplink } = require("../uplink");

const RENDER_REDIS_VERSION = "7.2.7";
const RENDER_REDIS_TARBALL = "https://download.redis.io/releases/redis-" + RENDER_REDIS_VERSION + ".tar.gz";

function isRenderEnv(env) {
  const e = env || process.env;
  return Boolean(
    e.RENDER === "true" ||
    e.RENDER === "1" ||
    (e.RENDER_SERVICE_ID && String(e.RENDER_SERVICE_ID).trim().length > 0) ||
    e.REDRELAY_FORCE_RENDER === "1"
  );
}

function readTextSafe(filePath) {
  try { if (fs.existsSync(filePath)) return fs.readFileSync(filePath, "utf8").trim(); } catch {}
  return "";
}

function readCgroupMemory() {
  const hostTotal = os.totalmem();
  let limitBytes = null;
  let usedBytes = null;

  // cgroup v2
  const v2Max = readTextSafe("/sys/fs/cgroup/memory.max");
  const v2Cur = readTextSafe("/sys/fs/cgroup/memory.current");
  if (v2Max && v2Max !== "max") {
    const n = Number(v2Max);
    if (Number.isFinite(n) && n > 64 * 1024 * 1024 && n < hostTotal * 2) limitBytes = n;
  }
  if (v2Cur) {
    const n = Number(v2Cur);
    if (Number.isFinite(n) && n > 0) usedBytes = n;
  }

  // cgroup v1 fallback
  if (!limitBytes) {
    const v1Max = Number(readTextSafe("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
    if (Number.isFinite(v1Max) && v1Max > 64 * 1024 * 1024 && v1Max < hostTotal * 2) limitBytes = v1Max;
  }
  if (!usedBytes) {
    const v1Cur = Number(readTextSafe("/sys/fs/cgroup/memory/memory.usage_in_bytes"));
    if (Number.isFinite(v1Cur) && v1Cur > 0) usedBytes = v1Cur;
  }

  const totalBytes = limitBytes || hostTotal;
  const finalUsed = usedBytes || Math.max(0, totalBytes - os.freemem());
  const totalMb = Math.round(totalBytes / 1048576);
  const usedMb = Math.min(totalMb, Math.round(finalUsed / 1048576));
  const availableMb = Math.max(0, totalMb - usedMb);
  const nodeRssMb = Math.round(process.memoryUsage().rss / 1048576);
  const usedPct = Number(((usedMb / Math.max(1, totalMb)) * 100).toFixed(1));
  return { totalMb, usedMb, availableMb, usedPct, nodeRssMb, oomRisk: usedPct >= 85, isContainerLimit: Boolean(limitBytes), swapTotalMb: 0, swapUsedMb: 0 };
}

function computeSafeRenderRedisMaxMemory(memInfo, env) {
  const e = env || process.env;
  if (e.REDRELAY_MAX_MEMORY && /^\d+(mb|gb|m|g)$/i.test(String(e.REDRELAY_MAX_MEMORY).trim())) {
    return String(e.REDRELAY_MAX_MEMORY).trim().toLowerCase();
  }
  const totalMb = (memInfo && memInfo.totalMb) || 512;
  // Keep ~55% headroom for Node.js + Linux + BGSAVE copy-on-write on 512MB Render free tier
  const capMb = Math.max(96, Math.min(2048, Math.floor(totalMb * 0.45)));
  return capMb + "mb";
}

function getRenderMetadata(env) {
  const e = env || process.env;
  const rawServiceId = String(e.RENDER_SERVICE_ID || ("srv_" + crypto.createHash("sha256").update(os.hostname()).digest("hex").slice(0, 12))).trim();
  const serviceId = rawServiceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  const serviceName = String(e.REDRELAY_NODE_NAME || e.RENDER_SERVICE_NAME || ("Render-" + serviceId.slice(-6))).trim().slice(0, 48);
  const region = String(e.RENDER_REGION || e.RENDER_INSTANCE_ID || "cloud").trim().slice(0, 32);
  let externalUrl = String(e.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (!externalUrl && e.RENDER_EXTERNAL_HOSTNAME) {
    externalUrl = "https://" + String(e.RENDER_EXTERNAL_HOSTNAME).trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  }
  const keepAliveUrl = externalUrl ? (externalUrl + "/_redrelay/ping") : "";
  const port = Number(e.PORT || 10000);
  return {
    provider: "render",
    runtimeType: "render",
    serviceId,
    deviceId: "render_" + serviceId,
    serviceName,
    region,
    instanceId: String(e.RENDER_INSTANCE_ID || os.hostname()).slice(0, 48),
    externalUrl,
    keepAliveUrl,
    port
  };
}

function getLocalIpAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return "127.0.0.1";
}

let cachedPublicIp = null;
async function resolvePublicIpOnce() {
  if (cachedPublicIp) return cachedPublicIp;
  try {
    const r = await fetch("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      const d = await r.json();
      if (d && d.ip) cachedPublicIp = String(d.ip).trim();
    }
  } catch {}
  return cachedPublicIp || getLocalIpAddress();
}

function findLocalRedisBinary() {
  const candidates = [
    process.env.REDRELAY_REDIS_BIN,
    path.join(process.cwd(), ".redrelay-bin", "redis-server"),
    path.join(__dirname, "..", "..", ".redrelay-bin", "redis-server"),
    path.join(APP_DIR, "bin", "redis-server")
  ].filter(Boolean);

  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }

  for (const bin of ["redis-server", "valkey-server"]) {
    const r = spawnSync("which", [bin], { encoding: "utf8", timeout: 2000 });
    if (r.status === 0 && r.stdout && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

function hasCmd(name) {
  const r = spawnSync("which", [name], { stdio: "ignore", timeout: 2000 });
  return r.status === 0;
}

async function ensureRenderRedisBinary() {
  const existing = findLocalRedisBinary();
  if (existing) return existing;

  const targetDir = path.join(process.cwd(), ".redrelay-bin");
  const targetBin = path.join(targetDir, "redis-server");
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });

  // Option A: Custom prebuilt static binary URL via env
  const customUrl = String(process.env.REDRELAY_REDIS_BIN_URL || "").trim();
  if (customUrl && /^https:\/\//i.test(customUrl)) {
    console.log("[RedRelay Render] Downloading Redis binary from REDRELAY_REDIS_BIN_URL...");
    const res = await fetch(customUrl, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error("Failed to download REDRELAY_REDIS_BIN_URL (HTTP " + res.status + ")");
    const buf = Buffer.from(await res.arrayBuffer());
    const expectedSha = String(process.env.REDRELAY_REDIS_BIN_SHA256 || "").trim().toLowerCase();
    if (process.env.NODE_ENV === "production" && !expectedSha) {
      throw new Error("REDRELAY_REDIS_BIN_SHA256 is required in production when using REDRELAY_REDIS_BIN_URL");
    }
    if (expectedSha) {
      const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
      if (actualSha !== expectedSha) throw new Error("SHA-256 mismatch for downloaded Redis binary! Expected " + expectedSha + " got " + actualSha);
    }
    fs.writeFileSync(targetBin, buf, { mode: 0o755 });
    fs.chmodSync(targetBin, 0o755);
    return targetBin;
  }

  // Option B: Rootless official Redis build from source (works inside Render Native Node buildpack)
  if (process.platform === "linux" && hasCmd("tar") && hasCmd("make") && (hasCmd("gcc") || hasCmd("cc"))) {
    const tmpDir = path.join(os.tmpdir(), "rr-redis-build-" + process.pid);
    fs.mkdirSync(tmpDir, { recursive: true });
    const tgzPath = path.join(tmpDir, "redis.tar.gz");
    try {
      console.log("[RedRelay Render] Local redis-server not found — building official Redis " + RENDER_REDIS_VERSION + " (rootless)...");
      const res = await fetch(RENDER_REDIS_TARBALL, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error("Redis tarball download failed: HTTP " + res.status);
      fs.writeFileSync(tgzPath, Buffer.from(await res.arrayBuffer()));

      const untar = spawnSync("tar", ["-xzf", tgzPath, "-C", tmpDir], { stdio: "inherit", timeout: 60000 });
      if (untar.status !== 0) throw new Error("Failed to extract Redis tarball");

      const srcDir = path.join(tmpDir, "redis-" + RENDER_REDIS_VERSION);
      const jobs = String(Math.max(1, Math.min(4, (os.cpus() || []).length || 2)));
      const build = spawnSync("make", ["-C", srcDir, "-j" + jobs, "MALLOC=libc", "BUILD_TLS=no", "redis-server"], {
        stdio: "inherit",
        timeout: 240000
      });
      const builtBin = path.join(srcDir, "src", "redis-server");
      if (build.status !== 0 || !fs.existsSync(builtBin)) {
        throw new Error("Rootless Redis build failed (exit " + build.status + ")");
      }
      fs.copyFileSync(builtBin, targetBin);
      fs.chmodSync(targetBin, 0o755);
      console.log("[RedRelay Render] Rootless redis-server built & cached at " + targetBin);
      return targetBin;
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  throw new Error(
    "No redis-server binary available on Render container and gcc/make not present. " +
    "Either set REDRELAY_REDIS_BIN_URL to a Linux x64 redis-server binary or use a Docker service with redis-server installed."
  );
}

function buildRenderProfile(meta, memInfo, publicIp) {
  const cpus = os.cpus() || [];
  const cpuModel = (cpus[0] && cpus[0].model) ? String(cpus[0].model).trim() : os.arch();
  return {
    platformType: "render",
    runtimeType: "render",
    durabilityClass: (process.env.REDRELAY_DATA_DIR || fs.existsSync("/var/data")) ? "persistent_disk" : "ephemeral",
    provider: "render",
    osFamily: "linux",
    osLabel: "Render Cloud (Linux " + os.release() + ")",
    deviceName: meta.serviceName,
    brand: "Render Cloud",
    model: meta.serviceId,
    region: meta.region,
    serviceName: meta.serviceName,
    serviceId: meta.serviceId,
    externalUrl: meta.externalUrl,
    keepAliveUrl: meta.keepAliveUrl,
    publicIp: publicIp || getLocalIpAddress(),
    androidVersion: null,
    sdkInt: null,
    soc: cpuModel.slice(0, 64),
    arch: process.arch,
    cpuCores: cpus.length || 1,
    totalRamMb: memInfo.totalMb,
    nodeVersion: process.version,
    agentVersion: AGENT_VERSION,
    termuxVersion: null
  };
}

let prevRenderCpu = null;
function readRenderCpuUsage() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  let usagePct = null;
  if (prevRenderCpu && total > prevRenderCpu.total) {
    const dt = total - prevRenderCpu.total;
    const di = idle - prevRenderCpu.idle;
    usagePct = Number(Math.max(0, Math.min(100, ((dt - di) / dt) * 100)).toFixed(1));
  }
  prevRenderCpu = { idle, total };
  const loads = os.loadavg();
  return {
    cores: cpus.length || 1,
    soc: (cpus[0] && cpus[0].model ? String(cpus[0].model).trim() : os.arch()).slice(0, 64),
    arch: process.arch,
    usagePct,
    avgFreqMhz: cpus[0] && cpus[0].speed ? Math.round(cpus[0].speed) : null,
    maxFreqMhz: null,
    load1m: Number((loads[0] || 0).toFixed(2)),
    load5m: Number((loads[1] || 0).toFixed(2)),
    load15m: Number((loads[2] || 0).toFixed(2))
  };
}

function getDirSizeBytes(dir) {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, entry));
      if (st.isFile()) total += st.size;
    }
  } catch {}
  return total;
}

async function collectRenderTelemetry(meta, publicIp, healthState) {
  const mem = readCgroupMemory();
  const profile = buildRenderProfile(meta, mem, publicIp);
  return {
    timestamp: new Date().toISOString(),
    platformType: "render",
    runtimeType: "render",
    osFamily: "linux",
    uptimeSec: Math.floor(process.uptime()),
    osUptimeSec: Math.floor(os.uptime()),
    privacy: { deviceInfo: true, battery: false, network: true, networkDetails: true, gps: false },
    alerts: [],
    device: profile,
    cpu: readRenderCpuUsage(),
    gpu: { model: "Cloud Virtual CPU", loadPct: null, curFreqMhz: null, maxFreqMhz: null, telemetryAvailable: false },
    memory: mem,
    storage: { mount: DATA_DIR, totalGb: null, usedGb: null, freeGb: null, usedPct: null, redisDataBytes: getDirSizeBytes(DATA_DIR) },
    battery: { enabled: false, redacted: true, percentage: null, charging: true, plugged: "CLOUD_AC", status: "CLOUD_SERVER", health: "GOOD", tempC: null },
    temperature: { batteryC: null, cpuC: null, highestReliableC: null, maxZoneC: null, zones: [] },
    network: {
      enabled: true,
      transport: "Render Cloud",
      operator: "Render (" + meta.region + ")",
      ipAddress: publicIp || getLocalIpAddress(),
      wifiConnected: false,
      wifiSsid: null,
      signalDbm: null,
      speed: { downloadBps: 0, uploadBps: 0, totalBps: 0 },
      dataUsedToday: { date: new Date().toISOString().slice(0, 10), termuxAgentTotalBytes: 0, deviceTotalBytes: 0 }
    },
    gps: { enabled: false, available: false, latitude: null, longitude: null },
    cloud: {
      provider: "render",
      serviceId: meta.serviceId,
      serviceName: meta.serviceName,
      region: meta.region,
      instanceId: meta.instanceId,
      externalUrl: meta.externalUrl,
      keepAliveUrl: meta.keepAliveUrl,
      ip: publicIp || getLocalIpAddress(),
      health: healthState.redisUp && healthState.uplinkConnected ? "healthy" : (healthState.redisUp ? "connecting_hub" : "starting"),
      httpPingsReceived: healthState.httpPingsReceived,
      lastHttpPingAt: healthState.lastHttpPingAt
    }
  };
}

async function bootstrapWithHub(hubUrl, cloudKey, meta, profile, initialTelemetry) {
  const endpoint = validateHubUrl(hubUrl) + "/api/cloud/bootstrap";
  let lastErr = null;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "RedRelay-Render-Agent/" + AGENT_VERSION },
        body: JSON.stringify({
          cloudKey,
          provider: "render",
          serviceId: meta.serviceId,
          serviceName: meta.serviceName,
          region: meta.region,
          externalUrl: meta.externalUrl,
          keepAliveUrl: meta.keepAliveUrl,
          ip: profile.publicIp,
          profile,
          initialTelemetry
        }),
        signal: AbortSignal.timeout(15000)
      });
      const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        throw new Error(data.error || ("Hub rejected REDRELAY_CLOUD_KEY (HTTP " + res.status + ")"));
      }
      if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    } catch (err) {
      lastErr = err;
      if (/rejected|Invalid|required/i.test(err.message)) throw err;
      const waitMs = Math.min(12000, attempt * 2000);
      console.log("[RedRelay Render] Waiting for Central Hub (attempt " + attempt + "/8): " + err.message + " — retrying in " + (waitMs / 1000) + "s...");
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr || new Error("Unable to reach Central Hub for Render bootstrap");
}

function startRenderHttpServer(meta, healthState, getStatsFn) {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");

    if (urlPath === "/_redrelay/ping" || urlPath === "/ping") {
      healthState.httpPingsReceived++;
      healthState.lastHttpPingAt = new Date().toISOString();
      const snap = getStatsFn();
      writeAudit("[RENDER_PONG] Hub keep-alive ping #" + healthState.httpPingsReceived + " (mem=" + snap.mem.usedMb + "/" + snap.mem.totalMb + "MB)");
      res.statusCode = 200;
      res.end(JSON.stringify({
        ok: true,
        pong: true,
        provider: "render",
        nodeId: healthState.nodeId || null,
        serviceId: meta.serviceId,
        serviceName: meta.serviceName,
        redis: healthState.redisUp ? "up" : "down",
        uplink: healthState.uplinkConnected ? "live" : "connecting",
        memUsedMb: snap.mem.usedMb,
        memMaxMb: snap.mem.totalMb,
        uptimeSec: Math.floor(process.uptime()),
        pings: healthState.httpPingsReceived,
        ts: new Date().toISOString()
      }));
      return;
    }

    if (urlPath === "/health" || urlPath === "/healthz" || urlPath === "/readyz") {
      const snap = getStatsFn();
      const ok = Boolean(healthState.redisUp);
      res.statusCode = (urlPath === "/readyz" && (!ok || !healthState.uplinkConnected)) ? 503 : 200;
      res.end(JSON.stringify({
        ok,
        status: healthState.status,
        provider: "render",
        nodeId: healthState.nodeId || null,
        serviceName: meta.serviceName,
        region: meta.region,
        redis: healthState.redisUp ? "up" : "down",
        uplink: healthState.uplinkConnected ? "live" : "offline",
        memory: snap.mem,
        ip: snap.publicIp,
        uptimeSec: Math.floor(process.uptime()),
        httpPingsReceived: healthState.httpPingsReceived,
        lastHttpPingAt: healthState.lastHttpPingAt,
        error: healthState.lastError || null
      }));
      return;
    }

    res.statusCode = 200;
    res.end(JSON.stringify({
      ok: true,
      service: "redrelay-render-node",
      version: AGENT_VERSION,
      provider: "render",
      serviceName: meta.serviceName,
      status: healthState.status,
      linked: Boolean(healthState.nodeId),
      redis: healthState.redisUp ? "up" : "starting",
      uplink: healthState.uplinkConnected ? "live" : "connecting",
      endpoints: { health: "/health", ping: "/_redrelay/ping" },
      error: healthState.lastError || null
    }));
  });

  server.listen(meta.port, "0.0.0.0", () => {
    console.log("[RedRelay Render] HTTP Health & Ping-Pong server listening on 0.0.0.0:" + meta.port + " (/_redrelay/ping)");
  });
  return server;
}

async function prepareBuild() {
  console.log("\n[RedRelay Render] Render environment detected during build — running non-interactive preparation...");
  ensureDirs();
  const bin = await ensureRenderRedisBinary();
  console.log("[RedRelay Render] Redis binary ready: " + bin);
  console.log("[RedRelay Render] Build setup complete! Use Start Command: npx redrelay start\n");
  return { ok: true, redisBinary: bin };
}

async function runStart(opts) {
  const o = opts || {};
  ensureDirs();
  const meta = getRenderMetadata(process.env);
  const mem = readCgroupMemory();
  const publicIp = await resolvePublicIpOnce();

  const healthState = {
    status: "starting",
    nodeId: null,
    redisUp: false,
    uplinkConnected: false,
    httpPingsReceived: 0,
    lastHttpPingAt: null,
    lastError: null
  };

  // 1. Bind $PORT IMMEDIATELY so Render health check passes without timeout!
  const httpServer = startRenderHttpServer(meta, healthState, () => ({ mem: readCgroupMemory(), publicIp }));

  const cloudKey = String(process.env.REDRELAY_CLOUD_KEY || "").trim();
  const hubUrl = validateHubUrl(o.hubUrl || process.env.REDRELAY_HUB_URL || "https://redrelay.onrender.com");

  let cfg = loadConfig();
  cfg.hubUrl = hubUrl;
  cfg.deviceId = meta.deviceId;
  cfg.deviceName = meta.serviceName;
  cfg.runtimeType = "render";
  cfg.redisUseUnixSocket = true;
  cfg.redisMaxMemory = computeSafeRenderRedisMaxMemory(mem, process.env);
  cfg.cloudMeta = {
    provider: "render",
    serviceId: meta.serviceId,
    serviceName: meta.serviceName,
    region: meta.region,
    externalUrl: meta.externalUrl,
    keepAliveUrl: meta.keepAliveUrl,
    ip: publicIp
  };

  if (!cloudKey && (!cfg.linked || !cfg.nodeId || !cfg.nodeSecret)) {
    healthState.status = "awaiting_cloud_key";
    healthState.lastError = "Set REDRELAY_CLOUD_KEY in Render Environment Variables (generate it in RedRelay Hub -> + Link Device -> Render Cloud) and redeploy.";
    console.error("\n[RedRelay Render] " + healthState.lastError + "\n");
    // Stay alive on $PORT so Render doesn't crash-loop; user can add env var cleanly
    await new Promise(() => {});
    return;
  }

  let redisMgr = null;
  let uplink = null;
  let shuttingDown = false;
  let watchdogTimer = null;

  try {
    // 2. Ensure rootless Redis binary
    const redisBin = await ensureRenderRedisBinary();
    cfg.redisBinaryPath = redisBin;

    // 3. Auto-pair / bootstrap with Central Hub (Zero Chrome, Zero manual approve!)
    const profile = buildRenderProfile(meta, mem, publicIp);
    const initTel = await collectRenderTelemetry(meta, publicIp, healthState);

    if (cloudKey) {
      console.log("[RedRelay Render] Auto-pairing with Central Hub (" + hubUrl + ")...");
      const boot = await bootstrapWithHub(hubUrl, cloudKey, meta, profile, initTel);
      cfg.linked = true;
      cfg.nodeId = boot.nodeId;
      cfg.nodeSecret = boot.nodeSecret;
      cfg.ownerUsername = boot.ownerUsername;
      cfg.wsUrl = boot.wsUrl;
      cfg.deviceName = boot.nodeName || meta.serviceName;
      healthState.nodeId = boot.nodeId;
      console.log("[RedRelay Render] Auto-paired & approved! Node ID: " + boot.nodeId + " (@" + boot.ownerUsername + ")");
    } else {
      healthState.nodeId = cfg.nodeId;
    }

    saveConfig(cfg);

    // 4. Start Local Redis in container
    initAudit((line) => { if (uplink) uplink.pushAuditLine(line); });
    updateGuardPolicy("performance", null, "performance", 95);
    redisMgr = new RedisManager(cfg);
    await redisMgr.startServer();
    healthState.redisUp = true;
    writeAudit("[RENDER_BOOT] Local Redis UP (maxmemory=" + cfg.redisMaxMemory + ", containerRam=" + mem.totalMb + "MB)");

    // 5. Connect persistent WSS uplink to Hub (with Render profile + Render telemetry)
    uplink = new HubUplink(cfg, redisMgr, (st) => {
      healthState.uplinkConnected = Boolean(st && st.connected);
      healthState.status = healthState.redisUp && healthState.uplinkConnected ? "online" : "reconnecting";
      healthState.lastError = st && st.lastError ? st.lastError : null;
      writeJsonAtomic(RUNTIME_FILE, {
        pid: process.pid, runtimeType: "render", nodeId: cfg.nodeId,
        redisUp: healthState.redisUp, uplink: st, updatedAt: new Date().toISOString()
      }, 0o600);
    });
    uplink.customProfileProvider = async () => buildRenderProfile(meta, readCgroupMemory(), publicIp);
    uplink.customTelemetryProvider = async () => collectRenderTelemetry(meta, publicIp, healthState);
    uplink.start();

    console.log("[RedRelay Render] Node LIVE! Keep-Alive endpoint: " + (meta.keepAliveUrl || ("http://0.0.0.0:" + meta.port + "/_redrelay/ping")));

    // 6. Foreground Redis Watchdog
    let wdBusy = false;
    watchdogTimer = setInterval(async () => {
      if (wdBusy || shuttingDown) return;
      wdBusy = true;
      try {
        const ok = await redisMgr.isLocalPingOk();
        healthState.redisUp = ok;
        if (!ok) {
          writeAudit("[RENDER_WATCHDOG] Redis unresponsive — restarting...");
          await redisMgr.startServer();
          healthState.redisUp = await redisMgr.isLocalPingOk();
        }
      } catch (e) {
        healthState.lastError = e.message;
      } finally { wdBusy = false; }
    }, 15000);
  } catch (err) {
    healthState.status = "error";
    healthState.lastError = err && err.message ? err.message : String(err);
    console.error("[RedRelay Render Fatal]", healthState.lastError);
    process.exit(1);
  }

  const gracefulStop = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    healthState.status = "draining";
    healthState.uplinkConnected = false;
    await new Promise((r) => setTimeout(r, 500));
    clearInterval(watchdogTimer);
    console.log("[RedRelay Render] Received " + sig + " — saving Redis & shutting down cleanly...");
    writeAudit("[RENDER_STOP] Graceful shutdown (" + sig + ")");
    if (uplink) uplink.stop();
    if (redisMgr) await redisMgr.stopServer().catch(() => {});
    try { httpServer.close(); } catch {}
    process.exit(0);
  };

  process.on("SIGTERM", () => gracefulStop("SIGTERM"));
  process.on("SIGINT", () => gracefulStop("SIGINT"));
}

module.exports = {
  isRenderEnv,
  readCgroupMemory,
  computeSafeRenderRedisMaxMemory,
  getRenderMetadata,
  findLocalRedisBinary,
  buildRenderProfile,
  prepareBuild,
  runStart
};


