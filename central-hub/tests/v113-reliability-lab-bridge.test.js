"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { getLabConfig, attachLabRoutes, stopLabBridge } = require("../src/lab-orchestrator");

test("v113 Reliability Lab: bridge config validates HTTPS/localhost and rejects insecure remote URLs", () => {
  const prevUrl = process.env.LAB_SERVICE_URL;
  const prevSec = process.env.LAB_API_SECRET;
  try {
    process.env.LAB_SERVICE_URL = "http://evil-remote.example.com";
    assert.equal(getLabConfig().configured, false);

    process.env.LAB_SERVICE_URL = "https://redrelay-lab.onrender.com/";
    process.env.LAB_API_SECRET = "test_secret_123";
    const cfg = getLabConfig();
    assert.equal(cfg.configured, true);
    assert.equal(cfg.baseUrl, "https://redrelay-lab.onrender.com");
    assert.equal(cfg.wsUrl, "wss://redrelay-lab.onrender.com/ws/lab");

    process.env.LAB_SERVICE_URL = "http://127.0.0.1:4050";
    const localCfg = getLabConfig();
    assert.equal(localCfg.configured, true);
    assert.equal(localCfg.wsUrl, "ws://127.0.0.1:4050/ws/lab");
  } finally {
    if (prevUrl === undefined) delete process.env.LAB_SERVICE_URL; else process.env.LAB_SERVICE_URL = prevUrl;
    if (prevSec === undefined) delete process.env.LAB_API_SECRET; else process.env.LAB_API_SECRET = prevSec;
    stopLabBridge();
  }
});

test("v113 Reliability Lab: /lab frontend preserves strict CSP (zero inline scripts, handlers, or CDNs)", () => {
  const pubDir = path.join(__dirname, "..", "public");
  const html = fs.readFileSync(path.join(pubDir, "lab.html"), "utf8");
  const js = fs.readFileSync(path.join(pubDir, "redrelay-lab.js"), "utf8");
  const css = fs.readFileSync(path.join(pubDir, "redrelay-lab.css"), "utf8");
  assert.ok(html.includes('src="/redrelay-lab.js"'));
  assert.ok(html.includes('href="/redrelay-lab.css"'));
  assert.ok(!/<script[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html), "Inline script forbidden by strict CSP");
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "Inline event handler forbidden by strict CSP");
  assert.ok(!/https?:\/\/(cdn\.|unpkg\.|cdnjs\.)/i.test(html + css + js), "External CDNs forbidden");
  assert.equal(typeof attachLabRoutes, "function");
});
