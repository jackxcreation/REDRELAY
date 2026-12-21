"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.0 Flagship Landing: GET / serves landing.html directly while /console, /dashboard & /pair stay auth-gated", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.match(srvSrc, /app\.get\("\/",\s*\(req,\s*res\)\s*=>\s*\{[\s\S]*?landing\.html/);
  assert.match(srvSrc, /req\.query\.code[\s\S]*?\/pair\?code=/);
  assert.match(srvSrc, /app\.get\(\["\/pair",\s*"\/dashboard",\s*"\/console"\]/);
});

test("v4.0 Flagship Landing: HTML, CSS, JS & 4 HD SVG assets exist, cover full project details & preserve strict CSP", () => {
  const landingHtml = fs.readFileSync(path.join(PUBLIC_DIR, "landing.html"), "utf8");
  const landingCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-landing.css"), "utf8");
  const landingJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-landing.js"), "utf8");

  // Strict CSP: zero inline scripts, zero inline event handlers, zero external CDNs in CSS
  assert.ok(landingHtml.includes('href="/redrelay-landing.css"'));
  assert.ok(landingHtml.includes('src="/redrelay-landing.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(landingHtml), false, "landing.html must have zero inline scripts");
  assert.equal(/on(click|change|input|mouseover)=/i.test(landingHtml), false, "landing.html must have zero inline handlers");
  assert.equal(/on(click|change|input)=/i.test(landingJs), false, "landing JS must have zero inline handlers");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(landingJs), false, "landing JS must not use native dialogs");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(landingJs), false, "landing JS must never store secrets");
  assert.equal(/https?:\/\//i.test(landingCss), false, "landing CSS must not use external CDNs");
  assert.match(landingCss, /prefers-reduced-motion/);

  // Verify all 4 bespoke HD SVG illustrations exist
  for (const svgName of ["eco-agent.svg", "eco-sdk.svg", "eco-hub.svg", "security-vault.svg"]) {
    const svgSrc = fs.readFileSync(path.join(PUBLIC_DIR, "assets", svgName), "utf8");
    assert.ok(svgSrc.includes("<svg") && svgSrc.includes("</svg>"), "Invalid SVG asset: " + svgName);
    assert.ok(landingHtml.includes("/assets/" + svgName), "landing.html must reference /assets/" + svgName);
  }

  // Verify complete project showcase content (Ecosystem, Setup, Connect/SDK, Creator & Origin)
  for (const needle of [
    "redrelay@" + require("../../redrelay/package.json").version, "redrelay-sdk@" + require("../../redrelay-sdk/package.json").version, "central-hub@" + require("../package.json").version,
    "REDRELAY_URI", "RedRelayIORedis", "Android Termux", "Render Cloud", "GitHub Actions",
    "Chandan Tripathy", "jackxcreation", "2026", "Odisha, India"
  ]) {
    assert.ok(landingHtml.includes(needle), "landing.html missing required showcase section/detail: " + needle);
  }
});
