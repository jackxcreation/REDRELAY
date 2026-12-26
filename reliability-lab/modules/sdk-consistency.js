"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { performance } = require("perf_hooks");
const { REPO_ROOT, detectPython } = require("../lib/env");
const { LocalGatewayHarness } = require("../lib/harness");
const { RedRelayClient } = require(path.join(REPO_ROOT, "redrelay-sdk", "src", "client"));
const { RedRelayEdgeClient } = require(path.join(REPO_ROOT, "redrelay-sdk", "src", "edge"));

const SPEC_PATH = path.join(__dirname, "..", "specs", "sdk-spec.json");

function normalizeHash(val) {
  if (val && typeof val === "object" && !Array.isArray(val)) return val;
  if (Array.isArray(val)) {
    const out = {};
    for (let i = 0; i < val.length; i += 2) out[String(val[i])] = String(val[i + 1] ?? "");
    return out;
  }
  return val;
}

function checkCase(specCase, outcome) {
  if (specCase.expectError) {
    return { ok: !outcome.ok, detail: outcome.ok ? "expected error but succeeded" : ("error=" + outcome.error) };
  }
  if (!outcome.ok) return { ok: false, detail: outcome.error };
  if (specCase.expectedObject) {
    const norm = normalizeHash(outcome.value);
    const ok = JSON.stringify(norm) === JSON.stringify(specCase.expectedObject);
    return { ok, detail: ok ? "" : ("got=" + JSON.stringify(norm)) };
  }
  const ok = outcome.value === specCase.expected;
  return { ok, detail: ok ? "" : ("expected=" + JSON.stringify(specCase.expected) + " got=" + JSON.stringify(outcome.value)) };
}

async function runSdkSuiteJs(name, execFn, specCases) {
  const results = [];
  for (const sc of specCases) {
    let outcome;
    try {
      const val = await execFn(sc.cmd);
      outcome = { ok: true, value: val };
    } catch (err) {
      outcome = { ok: false, error: err.message };
    }
    const check = checkCase(sc, outcome);
    results.push({ id: sc.id, status: check.ok ? "PASS" : "FAIL", detail: check.detail });
  }
  return { sdk: name, status: results.some((r) => r.status === "FAIL") ? "FAIL" : "PASS", results };
}

function runPythonSdkSpecAsync(pyBin, url, token, specCases) {
  const pyScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
from redrelay_py import RedRelay
url, token = sys.argv[2], sys.argv[3]
cases = json.loads(sys.argv[4])
r = RedRelay(url=url, token=token, db=0, allow_insecure=True)
out = []
for c in cases:
    try:
        val = r.cmd(c["cmd"])
        out.append({"id": c["id"], "ok": True, "value": val})
    except Exception as e:
        out.append({"id": c["id"], "ok": False, "error": str(e)})
r.close()
print(json.dumps(out))
`;
  return new Promise((resolve) => {
    const child = spawn(pyBin, ["-c", pyScript, path.join(REPO_ROOT, "redrelay-py"), url, token, JSON.stringify(specCases)], {
      shell: false
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch {}
      resolve({ sdk: "python", status: "FAIL", results: [{ id: "python_timeout", status: "FAIL", detail: "Python SDK spec timed out after 15s" }] });
    }, 15000);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ sdk: "python", status: "FAIL", results: [{ id: "python_spawn_error", status: "FAIL", detail: err.message }] });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        return resolve({
          sdk: "python",
          status: "FAIL",
          results: [{ id: "python_runner", status: "FAIL", detail: (stderr || stdout || ("exit " + code)).trim().slice(0, 240) }]
        });
      }
      try {
        const raw = JSON.parse(stdout.trim());
        const results = specCases.map((sc, i) => {
          const check = checkCase(sc, raw[i] || { ok: false, error: "missing result" });
          return { id: sc.id, status: check.ok ? "PASS" : "FAIL", detail: check.detail };
        });
        resolve({ sdk: "python", status: results.some((r) => r.status === "FAIL") ? "FAIL" : "PASS", results });
      } catch (e) {
        resolve({ sdk: "python", status: "FAIL", results: [{ id: "python_parse", status: "FAIL", detail: e.message }] });
      }
    });
  });
}

async function runSdkConsistency(opts = {}, emit = () => {}) {
  const t0 = performance.now();
  const spec = JSON.parse(fs.readFileSync(SPEC_PATH, "utf8"));
  const gw = new LocalGatewayHarness();
  const { url, token } = await gw.start();
  const sdks = {};
  const cases = [];

  try {
    // 1. Node WS SDK
    gw.store.clear(); gw.hashes.clear();
    const nodeClient = new RedRelayClient({ url, token, db: 0, allowInsecure: true });
    try {
      await nodeClient.connect();
      sdks.node = await runSdkSuiteJs("node", async (cmd) => {
        const r = await nodeClient.cmd(cmd);
        return r && typeof r === "object" && "result" in r ? r.result : r;
      }, spec.cases);
    } finally { nodeClient.close(); }
    cases.push({ id: "sdk_node_ws_parity", status: sdks.node.status, detail: `${sdks.node.results.filter((r) => r.status === "PASS").length}/${spec.cases.length} spec cases passed` });

    // 2. Edge Fetch SDK
    gw.store.clear(); gw.hashes.clear();
    const edgeClient = new RedRelayEdgeClient({ url, token, db: 0, allowInsecure: true });
    sdks.edge = await runSdkSuiteJs("edge", (cmd) => edgeClient.cmd(cmd), spec.cases);
    cases.push({ id: "sdk_edge_fetch_parity", status: sdks.edge.status, detail: `${sdks.edge.results.filter((r) => r.status === "PASS").length}/${spec.cases.length} spec cases passed` });

    // 3. Python SDK (non-blocking async spawn)
    const py = detectPython();
    if (py.available) {
      gw.store.clear(); gw.hashes.clear();
      sdks.python = await runPythonSdkSpecAsync(py.bin, url, token, spec.cases);
      cases.push({ id: "sdk_python_http_parity", status: sdks.python.status, detail: `${sdks.python.results.filter((r) => r.status === "PASS").length}/${spec.cases.length} spec cases passed` });
    } else {
      cases.push({ id: "sdk_python_http_parity", status: "SKIPPED", detail: "Python not installed on PATH" });
    }
  } finally {
    await gw.stop();
  }

  emit({ module: "sdk", message: "Cross-SDK behavioral parity checks complete" });
  const failed = cases.some((c) => c.status === "FAIL");
  return {
    module: "sdk",
    status: failed ? "FAIL" : "PASS",
    durationMs: Math.round(performance.now() - t0),
    note: "Executed shared spec across Node WS, Edge HTTP, and Python SDKs",
    sdks,
    cases
  };
}

module.exports = { runSdkConsistency };
