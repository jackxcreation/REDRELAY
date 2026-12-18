"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  CLI_COMMAND_CATALOG,
  BLOCKED_CLI_CMDS,
  BUILTIN_MACROS,
  tokenizeCliSafe,
  classifyCliCommand,
  computeLatencyPercentiles,
  sanitizeSnippetInput
} = require("../src/cli-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.6 CLI Backend: catalog, tokenizer, risk classifier, latency percentiles & macro sanitizer", () => {
  assert.ok(CLI_COMMAND_CATALOG.length >= 60, "Catalog must include 60+ Redis commands");
  assert.ok(BLOCKED_CLI_CMDS.includes("FLUSHALL") && BLOCKED_CLI_CMDS.includes("EVAL"));
  assert.ok(BUILTIN_MACROS.length >= 4);

  assert.deepEqual(tokenizeCliSafe('SET "user:1" \'hello world\' EX 60'), ["SET", "user:1", "hello world", "EX", "60"]);
  assert.equal(classifyCliCommand("PING").risk, "safe");
  assert.equal(classifyCliCommand("SET").risk, "write");
  assert.equal(classifyCliCommand("DEL").risk, "destructive");
  assert.equal(classifyCliCommand("FLUSHALL").risk, "blocked");
  assert.equal(classifyCliCommand("FLUSHALL").allowed, false);

  const pct = computeLatencyPercentiles([10, 20, 30, 40, 100]);
  assert.equal(pct.count, 5);
  assert.equal(pct.min, 10);
  assert.equal(pct.p50, 30);
  assert.equal(pct.max, 100);

  const mac = sanitizeSnippetInput({ name: "  Health Check  ", code: "PING\nDBSIZE", mode: "pipeline", db: 99, atomic: true, tags: "Diag, Read!" });
  assert.equal(mac.name, "Health Check");
  assert.equal(mac.mode, "pipeline");
  assert.equal(mac.db, 31, "DB index must clamp to 0..31");
  assert.equal(mac.atomic, true);
  assert.deepEqual(mac.tags, ["diag", "read"]);
});

test("v4.6 CLI Routes & Wiring: server mounts cli-orchestrator & all 6 CLI studio endpoints exist", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachCliRoutes(app"), "server.js must mount attachCliRoutes");

  const cliSrc = fs.readFileSync(path.join(__dirname, "../src/cli-orchestrator.js"), "utf8");
  for (const r of [
    "/api/cli/catalog",
    "/api/nodes/:nodeId/cli/exec",
    "/api/nodes/:nodeId/cli/bench",
    "/api/nodes/:nodeId/cli/history",
    "/api/cli/snippets",
    "/api/cli/snippets/:snippetId"
  ]) {
    assert.ok(cliSrc.includes('"' + r + '"'), "Missing CLI route: " + r);
  }
  assert.ok(cliSrc.includes('role: readOnlyGuard ? "readonly" : "admin"'), "CLI exec must enforce real readonly role when Safe Mode is ON");
});

test("v4.6 CLI UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const cliCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-cli.css"), "utf8");
  const cliJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-cli.js"), "utf8");
  const cliSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "cli-pipeline.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-cli.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-cli.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(cliSvg.includes("<svg") && cliSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(cliCss), false, "CLI CSS must not use external CDNs");
  assert.match(cliCss, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(cliJs), false, "CLI JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(cliJs), false, "CLI JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(cliJs), false, "CLI JS must never store secrets");
});
