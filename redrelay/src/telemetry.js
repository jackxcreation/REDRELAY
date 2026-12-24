"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { exec } = require("child_process");
const {
  DATA_DIR, USAGE_FILE, readJsonSafe, writeJsonAtomic,
  getIstDateKey, getPropAsync, initDeviceProfileAsync, loadConfig, isTermuxEnv
} = require("./config");
const { detectPlatform } = require("./platform");

function execAsync(cmd, timeoutMs) {
  return new Promise((resolve) => {
    exec(cmd, { timeout: timeoutMs || 3000, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout || "").trim());
    });
  });
}

function readTextSafe(filePath) {
  try { if (fs.existsSync(filePath)) return fs.readFileSync(filePath, "utf8").trim(); } catch {}
  return "";
}

// Empty sysfs text must stay "unknown": Number("") === 0 would fake a 0%
// battery / 0C reading, while a genuine "0" capacity must be kept.
function parseBatteryPercentage(rawText) {
  if (typeof rawText === "number") {
    return Number.isInteger(rawText) && rawText >= 0 && rawText <= 100 ? rawText : null;
  }
  if (typeof rawText !== "string") return null;
  const s = rawText.trim();
  if (!/^\d+$/.test(s)) return null;
  const cap = Number(s);
  return cap >= 0 && cap <= 100 ? cap : null;
}

// sysfs battery/temp is in tenths of a degree C; empty/non-numeric -> null.
function parseBatteryTempC(rawText) {
  if (typeof rawText !== "string" && typeof rawText !== "number") return null;
  const s = String(rawText).trim();
  if (s === "") return null;
  const rawT = Number(s);
  if (!Number.isFinite(rawT)) return null;
  const tempC = Number((rawT / 10).toFixed(1));
  return tempC >= -50 && tempC <= 100 ? tempC : null;
}

const cache = {
  battery: { data: null, at: 0 },
  thermal: { data: null, at: 0 },
  netInfo: { data: null, at: 0 },
  storage: { data: null, at: 0 },
  gpu: { data: null, at: 0 },
  gps: { data: null, at: 0 }
};

let inFlightCollection = null;
let prevCpuSnap = null;
let staticGpuModel = null;

function readCpuTimes() {
  if (process.platform === "linux" || isTermuxEnv()) {
    const procStat = readTextSafe("/proc/stat");
    if (procStat) {
      const line = procStat.split("\n")[0] || "";
      if (line.startsWith("cpu ")) {
        const parts = line.trim().split(/\s+/).slice(1).map(Number);
        const idle = (parts[3] || 0) + (parts[4] || 0);
        const total = parts.reduce((a, b) => a + (isNaN(b) ? 0 : b), 0);
        return { idle, total };
      }
    }
  }
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

function getCpuMetrics(soc) {
  const cur = readCpuTimes();
  let usagePct = null;
  if (prevCpuSnap && cur.total > prevCpuSnap.total) {
    const dTotal = cur.total - prevCpuSnap.total;
    const dIdle = cur.idle - prevCpuSnap.idle;
    usagePct = Number(Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100)).toFixed(1));
  }
  prevCpuSnap = cur;

  const cpus = os.cpus() || [];
  const cores = cpus.length || 1;
  const freqsMhz = [];

  if (isTermuxEnv() || process.platform === "linux") {
    for (let i = 0; i < Math.min(cores, 16); i++) {
      const khz = Number(readTextSafe("/sys/devices/system/cpu/cpu" + i + "/cpufreq/scaling_cur_freq"));
      if (khz > 0) freqsMhz.push(Math.round(khz / 1000));
    }
  }
  if (!freqsMhz.length) {
    for (const c of cpus) {
      if (c && c.speed > 0) freqsMhz.push(Math.round(c.speed));
    }
  }

  const avgFreqMhz = freqsMhz.length ? Math.round(freqsMhz.reduce((a, b) => a + b, 0) / freqsMhz.length) : null;
  const maxFreqMhz = freqsMhz.length ? Math.max.apply(null, freqsMhz) : null;
  const loads = os.loadavg();

  return {
    cores,
    soc: soc || ((cpus[0] && cpus[0].model) ? String(cpus[0].model).trim() : os.arch()),
    arch: process.arch,
    usagePct,
    avgFreqMhz,
    maxFreqMhz,
    load1m: Number((loads[0] || 0).toFixed(2)),
    load5m: Number((loads[1] || 0).toFixed(2)),
    load15m: Number((loads[2] || 0).toFixed(2))
  };
}

async function getGpuMetrics(force) {
  const now = Date.now();
  if (!force && cache.gpu.data && now - cache.gpu.at < 30000) return cache.gpu.data;

  const plat = detectPlatform();
  if (plat.isPc) {
    if (staticGpuModel === null) {
      if (plat.osFamily === "windows") {
        const out = await execAsync('powershell -NoProfile -Command "(Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)"', 3500);
        staticGpuModel = out || "PC GPU";
      } else if (plat.osFamily === "macos") {
        staticGpuModel = "Apple / Mac GPU";
      } else {
        staticGpuModel = "Linux GPU";
      }
    }
    cache.gpu = { data: { model: staticGpuModel, loadPct: null, curFreqMhz: null, maxFreqMhz: null, telemetryAvailable: false }, at: now };
    return cache.gpu.data;
  }

  if (staticGpuModel === null) {
    const [egl, vulk, drv] = await Promise.all([
      getPropAsync("ro.hardware.egl"),
      getPropAsync("ro.hardware.vulkan"),
      getPropAsync("ro.gfx.driver.0")
    ]);
    const raw = egl || vulk || drv || "";
    staticGpuModel = raw ? raw.toUpperCase() : "Android GPU";
  }

  let model = staticGpuModel, loadPct = null, curFreqMhz = null, maxFreqMhz = null;
  const kgslBusy = readTextSafe("/sys/class/kgsl/kgsl-3d0/gpu_busy_percentage");
  if (kgslBusy) {
    const m = kgslBusy.match(/(\d+(?:\.\d+)?)/);
    if (m) loadPct = Number(m[1]);
    if (model === "Android GPU") model = "Adreno";
  } else {
    const gpubusy = readTextSafe("/sys/class/kgsl/kgsl-3d0/gpubusy");
    if (gpubusy) {
      const parts = gpubusy.trim().split(/\s+/).map(Number);
      if (parts.length >= 2 && parts[1] > 0) loadPct = Number(Math.min(100, (parts[0] / parts[1]) * 100).toFixed(1));
      if (model === "Android GPU") model = "Adreno";
    }
  }
  const kgslClock = Number(readTextSafe("/sys/class/kgsl/kgsl-3d0/devfreq/cur_freq") || readTextSafe("/sys/class/kgsl/kgsl-3d0/clock_mhz"));
  if (kgslClock > 0) curFreqMhz = kgslClock > 10000 ? Math.round(kgslClock / 1000000) : Math.round(kgslClock);
  const kgslMax = Number(readTextSafe("/sys/class/kgsl/kgsl-3d0/devfreq/max_freq") || readTextSafe("/sys/class/kgsl/kgsl-3d0/max_clock_mhz"));
  if (kgslMax > 0) maxFreqMhz = kgslMax > 10000 ? Math.round(kgslMax / 1000000) : Math.round(kgslMax);

  if (loadPct === null) {
    const maliUtil = readTextSafe("/sys/devices/platform/mali/utilization") || readTextSafe("/sys/class/misc/mali0/device/utilization");
    if (maliUtil) {
      const n = Number(maliUtil.replace(/[^\d.]/g, ""));
      if (!isNaN(n)) loadPct = Math.min(100, n);
      if (model === "Android GPU") model = "Mali";
    }
  }

  cache.gpu = { data: { model, loadPct, curFreqMhz, maxFreqMhz, telemetryAvailable: loadPct !== null || curFreqMhz !== null }, at: now };
  return cache.gpu.data;
}

function getMemoryMetrics() {
  if (process.platform === "linux" || isTermuxEnv()) {
    const meminfo = readTextSafe("/proc/meminfo");
    if (meminfo) {
      const map = {};
      for (const line of meminfo.split("\n")) {
        const m = line.match(/^([^:]+):\s+(\d+)/);
        if (m) map[m[1]] = Number(m[2]) * 1024;
      }
      const totalBytes = map.MemTotal || os.totalmem();
      const availBytes = map.MemAvailable || map.MemFree || os.freemem();
      const usedBytes = Math.max(0, totalBytes - availBytes);
      return {
        totalMb: Math.round(totalBytes / 1048576),
        usedMb: Math.round(usedBytes / 1048576),
        availableMb: Math.round(availBytes / 1048576),
        usedPct: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
        swapTotalMb: Math.round((map.SwapTotal || 0) / 1048576),
        swapUsedMb: Math.round(Math.max(0, (map.SwapTotal || 0) - (map.SwapFree || 0)) / 1048576)
      };
    }
  }
  const totalBytes = os.totalmem(), freeBytes = os.freemem(), usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    totalMb: Math.round(totalBytes / 1048576),
    usedMb: Math.round(usedBytes / 1048576),
    availableMb: Math.round(freeBytes / 1048576),
    usedPct: Number(((usedBytes / Math.max(1, totalBytes)) * 100).toFixed(1)),
    swapTotalMb: 0,
    swapUsedMb: 0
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

async function getStorageMetrics(force) {
  const now = Date.now();
  if (!force && cache.storage.data && now - cache.storage.at < 300000) {
    cache.storage.data.redisDataBytes = getDirSizeBytes(DATA_DIR);
    return cache.storage.data;
  }

  let mount = os.homedir(), totalGb = null, usedGb = null, freeGb = null, usedPct = null;

  if (process.platform === "win32") {
    const driveLetter = (path.parse(os.homedir()).root || "C:\\").slice(0, 1);
    mount = driveLetter + ":\\";
    const psOut = await execAsync(
      'powershell -NoProfile -Command "$d=Get-PSDrive -Name ' + driveLetter + '; Write-Output ($d.Used.ToString() + \'|\' + $d.Free.ToString())"',
      3500
    );
    if (psOut && psOut.includes("|")) {
      const [uB, fB] = psOut.split("|").map(Number);
      const tB = uB + fB;
      if (tB > 0) {
        totalGb = Number((tB / 1073741824).toFixed(2));
        usedGb = Number((uB / 1073741824).toFixed(2));
        freeGb = Number((fB / 1073741824).toFixed(2));
        usedPct = Number(((uB / tB) * 100).toFixed(1));
      }
    }
  } else {
    mount = fs.existsSync("/data") && isTermuxEnv() ? "/data" : os.homedir();
    const dfOut = await execAsync('df -k "' + mount + '" 2>/dev/null | tail -n 1', 2500);
    if (dfOut) {
      const parts = dfOut.trim().split(/\s+/);
      if (parts.length >= 5) {
        const totalKb = Number(parts[1]), usedKb = Number(parts[2]), availKb = Number(parts[3]);
        if (totalKb > 0) {
          totalGb = Number((totalKb / 1048576).toFixed(2));
          usedGb = Number((usedKb / 1048576).toFixed(2));
          freeGb = Number((availKb / 1048576).toFixed(2));
          usedPct = Number(((usedKb / totalKb) * 100).toFixed(1));
        }
      }
    }
  }

  cache.storage = {
    data: { mount, totalGb, usedGb, freeGb, usedPct, redisDataBytes: getDirSizeBytes(DATA_DIR) },
    at: now
  };
  return cache.storage.data;
}

async function getBatteryOnly(force) {
  const now = Date.now();
  if (!force && cache.battery.data && now - cache.battery.at < 30000) return cache.battery.data;

  const plat = detectPlatform();
  let battery = {
    percentage: null, charging: false, plugged: "UNKNOWN", status: "UNKNOWN",
    health: "UNKNOWN", tempC: null, currentMa: null, voltageV: null, source: "none"
  };

  if (plat.isTermux) {
    const apiRaw = await execAsync("termux-battery-status", 3000);
    if (apiRaw && apiRaw.startsWith("{")) {
      try {
        const b = JSON.parse(apiRaw);
        const status = String(b.status || "UNKNOWN").toUpperCase();
        const plugged = String(b.plugged || "UNPLUGGED").toUpperCase();
        const charging = status === "CHARGING" || status === "FULL" || (plugged !== "UNPLUGGED" && plugged !== "UNKNOWN");
        battery = {
          percentage: parseBatteryPercentage(b.percentage),
          charging, plugged, status,
          health: String(b.health || "UNKNOWN").toUpperCase(),
          tempC: (typeof b.temperature === "number" && Number.isFinite(b.temperature)) ? Number(b.temperature.toFixed(1)) : null,
          currentMa: b.current !== undefined ? Math.round(Number(b.current) / 1000) : null,
          voltageV: null, source: "termux-api"
        };
      } catch {}
    }
    if (battery.percentage === null) {
      const cap = parseBatteryPercentage(readTextSafe("/sys/class/power_supply/battery/capacity"));
      if (cap !== null) { battery.percentage = cap; battery.source = "sysfs"; }
    }
    if (battery.tempC === null) {
      battery.tempC = parseBatteryTempC(readTextSafe("/sys/class/power_supply/battery/temp"));
    }
    const voltUv = Number(readTextSafe("/sys/class/power_supply/battery/voltage_now"));
    if (voltUv > 100000) battery.voltageV = Number((voltUv / 1000000).toFixed(2));
    if (battery.status === "UNKNOWN") {
      const st = readTextSafe("/sys/class/power_supply/battery/status");
      if (st) { battery.status = st.toUpperCase(); battery.charging = battery.status === "CHARGING" || battery.status === "FULL"; }
    }
  } else if (plat.osFamily === "windows") {
    const psOut = await execAsync('powershell -NoProfile -Command "$b=Get-CimInstance Win32_Battery | Select-Object -First 1; if($b){Write-Output ($b.EstimatedChargeRemaining.ToString() + \'|\' + $b.BatteryStatus.ToString())}else{Write-Output \'DESKTOP\'}"', 3500);
    if (psOut === "DESKTOP" || !psOut) {
      battery = { percentage: null, charging: true, plugged: "AC", status: "AC_DESKTOP", health: "GOOD", tempC: null, currentMa: null, voltageV: null, source: "windows_ac" };
    } else if (psOut.includes("|")) {
      const [pct, stCode] = psOut.split("|").map(Number);
      const charging = stCode === 2 || stCode === 6 || stCode === 7 || stCode === 8 || stCode === 9;
      battery = { percentage: isNaN(pct) ? null : pct, charging, plugged: charging ? "AC" : "UNPLUGGED", status: charging ? "CHARGING" : "DISCHARGING", health: "GOOD", tempC: null, currentMa: null, voltageV: null, source: "windows_cim" };
    }
  } else if (plat.osFamily === "macos") {
    const pm = await execAsync("pmset -g batt", 2500);
    const m = pm.match(/(\d+)%/);
    const charging = /AC Power|charging|charged/i.test(pm);
    battery = { percentage: m ? Number(m[1]) : null, charging, plugged: charging ? "AC" : "UNPLUGGED", status: charging ? "CHARGING" : "DISCHARGING", health: "GOOD", tempC: null, currentMa: null, voltageV: null, source: "macos_pmset" };
  } else {
    // Linux laptop or desktop
    // A genuine BAT0 "0" must not fall through to BAT1; only unknown does.
    let cap = parseBatteryPercentage(readTextSafe("/sys/class/power_supply/BAT0/capacity"));
    if (cap === null) cap = parseBatteryPercentage(readTextSafe("/sys/class/power_supply/BAT1/capacity"));
    const st = readTextSafe("/sys/class/power_supply/BAT0/status") || readTextSafe("/sys/class/power_supply/BAT1/status");
    if (cap !== null) {
      const charging = /charging|full/i.test(st);
      battery = { percentage: cap, charging, plugged: charging ? "AC" : "UNPLUGGED", status: (st || "UNKNOWN").toUpperCase(), health: "GOOD", tempC: null, currentMa: null, voltageV: null, source: "linux_sysfs" };
    } else {
      battery = { percentage: null, charging: true, plugged: "AC", status: "AC_DESKTOP", health: "GOOD", tempC: null, currentMa: null, voltageV: null, source: "linux_ac" };
    }
  }

  cache.battery = { data: battery, at: now };
  return battery;
}

function readThermalZones(force) {
  const now = Date.now();
  if (!force && cache.thermal.data && now - cache.thermal.at < 12000) return cache.thermal.data;
  const zones = [];
  let cpuTempC = null;
  if (process.platform === "linux" || isTermuxEnv()) {
    try {
      const dir = "/sys/class/thermal";
      if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir).filter((x) => x.startsWith("thermal_zone"));
        for (const z of entries.slice(0, 24)) {
          const zType = readTextSafe(path.join(dir, z, "type"));
          const raw = Number(readTextSafe(path.join(dir, z, "temp")));
          if (!zType || isNaN(raw) || raw <= 0) continue;
          const c = raw > 1000 ? Number((raw / 1000).toFixed(1)) : raw > 150 ? Number((raw / 10).toFixed(1)) : Number(raw.toFixed(1));
          if (c > 5 && c < 115) {
            zones.push({ type: zType, tempC: c });
            if (cpuTempC === null && /cpu|soc|tsens|ap_therm|mtktscpu|x86_pkg/i.test(zType)) cpuTempC = c;
          }
        }
      }
    } catch {}
  }
  cache.thermal = { data: { cpuC: cpuTempC, zones: zones.slice(0, 8) }, at: now };
  return cache.thermal.data;
}

function computeEffectiveThermalC(batteryC, cpuC) {
  const bat = typeof batteryC === "number" && !isNaN(batteryC) ? batteryC : null;
  const cpu = typeof cpuC === "number" && !isNaN(cpuC) ? cpuC : null;
  // Modern Android SoC/CPU sensors sit at 48-60C under normal 5G load while battery stays cool (30-36C).
  // Use battery temp for mobile thermal safety (44-46C), escalating on CPU only when genuinely critical (>= 75C).
  if (cpu !== null && cpu >= 75) {
    return bat !== null ? Math.max(bat, cpu) : cpu;
  }
  if (bat !== null) return bat;
  return null;
}

async function getThermalSnapshot(force) {
  const battery = await getBatteryOnly(force);
  const tz = readThermalZones(force);
  const highestReliableC = computeEffectiveThermalC(battery.tempC, tz.cpuC);
  return {
    battery,
    temperature: {
      batteryC: battery.tempC, cpuC: tz.cpuC, highestReliableC,
      maxZoneC: tz.zones.length ? Math.max.apply(null, tz.zones.map((z) => z.tempC)) : battery.tempC,
      zones: tz.zones
    }
  };
}

let prevNetSnap = null;
let lastUsagePersistAt = 0;

function loadDailyUsage() {
  const today = getIstDateKey();
  const saved = readJsonSafe(USAGE_FILE, null);
  if (saved && saved.date === today) return saved;
  const fresh = { date: today, agentRxBytes: 0, agentTxBytes: 0, deviceRxBytes: 0, deviceTxBytes: 0, updatedAt: new Date().toISOString() };
  writeJsonAtomic(USAGE_FILE, fresh, 0o600);
  return fresh;
}

let dailyUsage = loadDailyUsage();

function rotateDailyIfNeeded() {
  const today = getIstDateKey();
  if (dailyUsage.date !== today) {
    dailyUsage = { date: today, agentRxBytes: 0, agentTxBytes: 0, deviceRxBytes: 0, deviceTxBytes: 0, updatedAt: new Date().toISOString() };
    writeJsonAtomic(USAGE_FILE, dailyUsage, 0o600);
  }
}

function recordAgentTraffic(rxBytes, txBytes) {
  rotateDailyIfNeeded();
  if (rxBytes > 0) dailyUsage.agentRxBytes += rxBytes;
  if (txBytes > 0) dailyUsage.agentTxBytes += txBytes;
}

function persistUsage(force) {
  const now = Date.now();
  if (force || now - lastUsagePersistAt >= 20000) {
    dailyUsage.updatedAt = new Date().toISOString();
    writeJsonAtomic(USAGE_FILE, dailyUsage, 0o600);
    lastUsagePersistAt = now;
  }
}

async function readInterfaceBytes() {
  if (process.platform === "win32") {
    const out = await execAsync("netstat -e", 2500);
    const m = out.match(/Bytes\s+(\d+)\s+(\d+)/i);
    if (m) return { rx: Number(m[1]) || 0, tx: Number(m[2]) || 0 };
    return { rx: 0, tx: 0 };
  }
  const raw = readTextSafe("/proc/net/dev");
  let rx = 0, tx = 0;
  if (!raw) return { rx, tx };
  for (const line of raw.split("\n").slice(2)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes(":")) continue;
    const parts = trimmed.split(":");
    const iface = parts[0].trim();
    if (iface === "lo" || iface.startsWith("dummy") || iface.startsWith("ip6tnl")) continue;
    const cols = parts[1].trim().split(/\s+/).map(Number);
    rx += cols[0] || 0;
    tx += cols[8] || 0;
  }
  return { rx, tx };
}

function mapNetworkGeneration(rawType) {
  const s = String(rawType || "").toUpperCase();
  if (!s || s === "UNKNOWN" || s === "NONE") return "Unknown";
  if (s.includes("NR") || s.includes("5G")) return "5G NR";
  if (s.includes("LTE_CA")) return "4G+ LTE";
  if (s.includes("LTE") || s.includes("4G")) return "4G LTE";
  if (s.includes("HSPAP") || s.includes("HSPA") || s.includes("UMTS") || s.includes("3G")) return "3G";
  if (s.includes("EDGE") || s.includes("GPRS") || s.includes("2G")) return "2G";
  return s;
}

async function getSlowNetInfo(force, includeSensitiveDetails) {
  const now = Date.now();
  if (!force && cache.netInfo.data && now - cache.netInfo.at < 45000) {
    const base = { ...cache.netInfo.data };
    if (!includeSensitiveDetails) { base.wifiSsid = null; base.ipAddress = null; }
    return base;
  }

  const plat = detectPlatform();
  let operator = "", networkTypeRaw = "", generation = "Unknown", signalDbm = null;
  let wifiConnected = false, wifiSsid = null, wifiLinkMbps = null, ipAddress = null, transport = "Network";

  if (plat.isTermux) {
    const [teleRaw, wifiRaw, cellRaw] = await Promise.all([
      execAsync("termux-telephony-deviceinfo", 2500),
      execAsync("termux-wifi-connectioninfo", 2500),
      execAsync("termux-telephony-cellinfo", 2500)
    ]);
    if (teleRaw && teleRaw.startsWith("{")) {
      try { const t = JSON.parse(teleRaw); operator = t.network_operator_name || t.sim_operator_name || ""; networkTypeRaw = t.network_type || ""; generation = mapNetworkGeneration(networkTypeRaw); } catch {}
    }
    if (!operator) { const propOp = await getPropAsync("gsm.operator.alpha"); if (propOp) operator = propOp.split(",").filter(Boolean)[0] || ""; }
    if (generation === "Unknown") { const propType = await getPropAsync("gsm.network.type"); if (propType) { networkTypeRaw = propType.split(",").filter(Boolean)[0] || ""; generation = mapNetworkGeneration(networkTypeRaw); } }
    if (cellRaw && cellRaw.startsWith("[")) {
      try { const cells = JSON.parse(cellRaw); const reg = cells.find((c) => c && c.registered) || cells[0]; if (reg) { if (reg.dbm !== undefined) signalDbm = Number(reg.dbm); if (reg.type && generation === "Unknown") generation = mapNetworkGeneration(reg.type); } } catch {}
    }
    if (wifiRaw && wifiRaw.startsWith("{")) {
      try { const w = JSON.parse(wifiRaw); if (w.supplicant_state === "COMPLETED" || (w.ip && w.ip !== "0.0.0.0")) { wifiConnected = true; wifiSsid = w.ssid && w.ssid !== "<unknown ssid>" ? w.ssid : "WiFi"; wifiLinkMbps = w.link_speed_mbps || null; ipAddress = w.ip || null; if (w.rssi !== undefined && signalDbm === null) signalDbm = Number(w.rssi); } } catch {}
    }
    transport = wifiConnected ? "WiFi" : (generation !== "Unknown" ? generation : "Cellular");
  } else {
    // PC Network interface discovery (Windows/macOS/Linux)
    const nets = os.networkInterfaces();
    let activeIface = "";
    for (const name of Object.keys(nets)) {
      for (const ni of nets[name] || []) {
        if (ni.family === "IPv4" && !ni.internal) { ipAddress = ni.address; activeIface = name; break; }
      }
      if (ipAddress) break;
    }
    const isWifi = /wi-?fi|wlan|wl|airport/i.test(activeIface);
    wifiConnected = isWifi;
    transport = isWifi ? "PC WiFi" : "PC Ethernet";
    operator = activeIface || plat.osLabel;
  }

  if (!ipAddress) {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const ni of nets[name] || []) { if (ni.family === "IPv4" && !ni.internal) { ipAddress = ni.address; break; } }
      if (ipAddress) break;
    }
  }

  cache.netInfo = {
    data: { transport, operator: operator || "Unknown", cellularGeneration: generation, cellularRawType: networkTypeRaw || null, wifiConnected, wifiSsid, wifiLinkMbps, signalDbm, ipAddress },
    at: now
  };
  const out = { ...cache.netInfo.data };
  if (!includeSensitiveDetails) { out.wifiSsid = null; out.ipAddress = null; }
  return out;
}

async function getNetworkMetrics(force, includeSensitiveDetails) {
  rotateDailyIfNeeded();
  const now = Date.now();
  const curNet = await readInterfaceBytes();
  let rxBps = 0, txBps = 0;

  if (prevNetSnap && now > prevNetSnap.ts) {
    const dtSec = (now - prevNetSnap.ts) / 1000;
    const dRx = Math.max(0, curNet.rx - prevNetSnap.rx);
    const dTx = Math.max(0, curNet.tx - prevNetSnap.tx);
    rxBps = Math.round(dRx / dtSec);
    txBps = Math.round(dTx / dtSec);
    dailyUsage.deviceRxBytes += dRx;
    dailyUsage.deviceTxBytes += dTx;
  }
  prevNetSnap = { rx: curNet.rx, tx: curNet.tx, ts: now };
  persistUsage(false);

  const info = await getSlowNetInfo(force, includeSensitiveDetails);
  return {
    enabled: true,
    ...info,
    speed: { downloadBps: rxBps, uploadBps: txBps, totalBps: rxBps + txBps },
    dataUsedToday: {
      date: dailyUsage.date,
      termuxAgentRxBytes: dailyUsage.agentRxBytes,
      termuxAgentTxBytes: dailyUsage.agentTxBytes,
      termuxAgentTotalBytes: dailyUsage.agentRxBytes + dailyUsage.agentTxBytes,
      deviceRxBytes: dailyUsage.deviceRxBytes,
      deviceTxBytes: dailyUsage.deviceTxBytes,
      deviceTotalBytes: dailyUsage.deviceRxBytes + dailyUsage.deviceTxBytes
    }
  };
}

async function getGpsMetrics(enabled, force, intervalMs) {
  if (!enabled || !isTermuxEnv()) {
    return { enabled: false, available: false, latitude: null, longitude: null, altitude: null, accuracyM: null, speedMps: null, provider: null, updatedAt: null };
  }
  const now = Date.now(), ttl = intervalMs || 60000;
  if (!force && cache.gps.data && now - cache.gps.at < ttl) return cache.gps.data;
  cache.gps.at = now;
  let raw = await execAsync("termux-location -p gps -r last", 4000);
  if (!raw || !raw.startsWith("{")) raw = await execAsync("termux-location -p network -r last", 4000);
  if (raw && raw.startsWith("{")) {
    try {
      const g = JSON.parse(raw);
      if (typeof g.latitude === "number" && typeof g.longitude === "number") {
        cache.gps.data = {
          enabled: true, available: true,
          latitude: Number(g.latitude.toFixed(6)), longitude: Number(g.longitude.toFixed(6)),
          altitude: g.altitude !== undefined ? Number(Number(g.altitude).toFixed(1)) : null,
          accuracyM: g.accuracy !== undefined ? Number(Number(g.accuracy).toFixed(1)) : null,
          speedMps: g.speed !== undefined ? Number(Number(g.speed).toFixed(2)) : null,
          provider: g.provider || "gps", updatedAt: new Date().toISOString()
        };
        return cache.gps.data;
      }
    } catch {}
  }
  return cache.gps.data || { enabled: true, available: false, latitude: null, longitude: null, altitude: null, accuracyM: null, speedMps: null, provider: null, updatedAt: null };
}

async function collectTelemetry(opts) {
  const options = opts || {};
  if (inFlightCollection && !options.force) return inFlightCollection;

  const task = (async () => {
    const cfg = options.cfg || loadConfig();
    const priv = Object.assign({ deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false }, cfg.telemetry || {});
    const force = Boolean(options.force);
    const plat = detectPlatform();

    const [profile, storage, thermalSnap, network, gps, gpu] = await Promise.all([
      priv.deviceInfo ? initDeviceProfileAsync(false) : Promise.resolve({ redacted: true, platformType: plat.mode, deviceName: cfg.deviceName || "Redacted Node" }),
      getStorageMetrics(force),
      getThermalSnapshot(force),
      priv.network ? getNetworkMetrics(force, Boolean(priv.networkDetails)) : Promise.resolve({ enabled: false, redacted: true, transport: "Hidden", operator: "Hidden", speed: { downloadBps: 0, uploadBps: 0, totalBps: 0 }, dataUsedToday: null }),
      getGpsMetrics(Boolean(priv.gps), Boolean(options.forceGps), cfg.gpsIntervalMs),
      priv.deviceInfo ? getGpuMetrics(force) : Promise.resolve({ redacted: true, model: "Hidden", loadPct: null, curFreqMhz: null })
    ]);

    const alerts = [];
    if (storage && storage.usedPct !== null && storage.usedPct >= 90) {
      alerts.push({ level: "critical", code: "DISK_FULL", message: "Device storage at " + storage.usedPct + "%" });
    }
    if (thermalSnap.temperature.highestReliableC !== null && thermalSnap.temperature.highestReliableC >= (cfg.thermalHardCutoffC || 46)) {
      alerts.push({ level: "critical", code: "THERMAL_CUTOFF", message: "Device temperature " + thermalSnap.temperature.highestReliableC + "C (writes paused)" });
    }

    return {
      timestamp: new Date().toISOString(),
      platformType: plat.mode,
      osFamily: plat.osFamily,
      uptimeSec: Math.floor(process.uptime()),
      osUptimeSec: Math.floor(os.uptime()),
      privacy: priv,
      alerts,
      device: profile,
      cpu: getCpuMetrics(priv.deviceInfo ? profile.soc : "Hidden"),
      gpu,
      memory: getMemoryMetrics(),
      storage,
      battery: priv.battery ? thermalSnap.battery : { enabled: false, redacted: true, percentage: null, charging: null, status: "HIDDEN", health: "HIDDEN", tempC: null },
      temperature: thermalSnap.temperature,
      network,
      gps
    };
  })();

  inFlightCollection = task;
  try { return await task; } finally { if (inFlightCollection === task) inFlightCollection = null; }
}

module.exports = { collectTelemetry, recordAgentTraffic, persistUsage, getThermalSnapshot, computeEffectiveThermalC, parseBatteryPercentage, parseBatteryTempC };
