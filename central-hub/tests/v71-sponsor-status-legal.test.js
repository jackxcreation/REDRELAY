"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const SRC_DIR = path.join(__dirname, "..", "src");

test("v7.1 Sponsor, Status & Legal: all public pages, QR engine & routes exist with strict CSP and zero CDN", () => {
  const srvSrc = fs.readFileSync(path.join(SRC_DIR, "server.js"), "utf8");
  for (const route of [
    'app.get("/api/public/sponsor"',
    'app.get("/api/public/sponsor/supporters"',
    'app.post("/api/public/sponsor/utr"',
    'app.get("/api/admin/sponsor/tips"',
    'app.get("/api/admin/sponsor/tips/export.csv"',
    'app.get("/api/public/status"',
    'app.get("/support"',
    'app.get("/status"',
    'app.get("/privacy"',
    'app.get("/terms"'
  ]) {
    assert.ok(srvSrc.includes(route), "server.js missing route: " + route);
  }

  for (const page of ["support.html", "status.html", "privacy.html", "terms.html"]) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, page), "utf8");
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, page + " must have zero inline scripts");
    assert.equal(/on(click|change|input|mouseover)=/i.test(html), false, page + " must have zero inline handlers");
  }

  const supportHtml = fs.readFileSync(path.join(PUBLIC_DIR, "support.html"), "utf8");
  assert.ok(supportHtml.includes('property="og:title"'), "support.html must include OG tags");
  assert.ok(supportHtml.includes('id="rsSupportersSec"'), "support.html must include Supporters Wall mount");

  const sponsorCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-sponsor.css"), "utf8");
  assert.equal(/https?:\/\//i.test(sponsorCss), false, "redrelay-sponsor.css must not use external CDNs");
  assert.match(sponsorCss, /prefers-reduced-motion/);

  for (const jsFile of ["redrelay-qr.js", "redrelay-sponsor.js", "redrelay-status.js"]) {
    const js = fs.readFileSync(path.join(PUBLIC_DIR, jsFile), "utf8");
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, jsFile + " must not use native dialogs");
    assert.equal(/on(click|change|input)=/i.test(js), false, jsFile + " must not inject inline event handlers");
    assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, jsFile + " must not store secrets");
  }
});
