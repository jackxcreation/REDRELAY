"use strict";

const os = require("os");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function probeBin(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 4000, shell: false });
  if (res.error || res.status !== 0) return { available: false, version: null };
  const raw = ((res.stdout || "") + "\n" + (res.stderr || "")).trim().split(/\r?\n/)[0] || "installed";
  return { available: true, version: raw.trim() };
}

function detectPython() {
  for (const bin of (process.platform === "win32" ? ["python", "python3"] : ["python3", "python"])) {
    const p = probeBin(bin, ["--version"]);
    if (p.available) return { bin, ...p };
  }
  return { bin: null, available: false, version: null };
}

function collectEnvironment() {
  const py = detectPython();
  const redisServer = probeBin("redis-server", ["--version"]);
  const redisCli = probeBin("redis-cli", ["--version"]);
  const docker = probeBin("docker", ["--version"]);
  const mongod = probeBin("mongod", ["--version"]);

  const packages = {
    compat: fs.existsSync(path.join(REPO_ROOT, "compat", "corpus", "commands.js")),
    redrelaySdk: fs.existsSync(path.join(REPO_ROOT, "redrelay-sdk", "src", "client.js")),
    redrelayPy: fs.existsSync(path.join(REPO_ROOT, "redrelay-py", "redrelay_py", "client.py")),
    centralHub: fs.existsSync(path.join(REPO_ROOT, "central-hub", "src", "relay.js")),
    redrelayAgent: fs.existsSync(path.join(REPO_ROOT, "redrelay", "src", "uplink.js"))
  };

  return {
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpus: os.cpus().length,
    totalMemMb: Math.round(os.totalmem() / 1048576),
    freeMemMb: Math.round(os.freemem() / 1048576),
    hostname: os.hostname(),
    isRender: Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID),
    toolchains: {
      python: py,
      redisServer,
      redisCli,
      docker,
      mongod
    },
    packages,
    envFlags: {
      hasRedisUrl: Boolean(process.env.REDIS_URL),
      hasRedRelayUri: Boolean(process.env.REDRELAY_URI),
      hasLabMongoUri: Boolean(process.env.LAB_MONGODB_URI)
    }
  };
}

function runDoctor() {
  const env = collectEnvironment();
  const checks = [
    { id: "node", status: Number(process.versions.node.split(".")[0]) >= 20 ? "PASS" : "FAIL", detail: env.nodeVersion },
    { id: "compat_corpus", status: env.packages.compat ? "PASS" : "FAIL", detail: env.packages.compat ? "compat/corpus/commands.js found" : "Missing compat corpus" },
    { id: "redrelay_sdk", status: env.packages.redrelaySdk ? "PASS" : "FAIL", detail: env.packages.redrelaySdk ? "redrelay-sdk/src found" : "Missing redrelay-sdk" },
    { id: "redrelay_py", status: env.packages.redrelayPy && env.toolchains.python.available ? "PASS" : "SKIPPED", detail: env.toolchains.python.available ? (env.toolchains.python.version + " + redrelay-py") : "Python not on PATH" },
    { id: "central_hub", status: env.packages.centralHub ? "PASS" : "FAIL", detail: env.packages.centralHub ? "central-hub/src/relay.js found" : "Missing central-hub" },
    { id: "redis_server", status: env.toolchains.redisServer.available || env.envFlags.hasRedisUrl ? "PASS" : "SKIPPED", detail: env.toolchains.redisServer.available ? env.toolchains.redisServer.version : (env.envFlags.hasRedisUrl ? "Using REDIS_URL" : "redis-server not on PATH (live Redis modules will report SKIPPED locally; bundled inside Render Docker image)") },
    { id: "docker", status: env.toolchains.docker.available ? "PASS" : "SKIPPED", detail: env.toolchains.docker.available ? env.toolchains.docker.version : "Docker not on PATH (optional when running inside Render Lab container)" }
  ];
  const ok = !checks.some((c) => c.status === "FAIL");
  return { ok, environment: env, checks };
}

module.exports = { REPO_ROOT, collectEnvironment, runDoctor, detectPython, probeBin };
