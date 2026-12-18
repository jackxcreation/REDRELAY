"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v3.9.3: Liquid Glass UI engine is wired into Console, Login & Signup with strict CSP & accessibility compliance", () => {
  const glassCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.css"), "utf8");
  const glassJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.js"), "utf8");

  for (const page of ["index.html", "login.html", "signup.html"]) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, page), "utf8");
    assert.ok(html.includes('href="/redrelay-glass.css"'), page + " must load /redrelay-glass.css");
    assert.ok(html.includes('src="/redrelay-glass.js"'), page + " must load /redrelay-glass.js");
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, page + " must have zero inline scripts");
  }

  assert.match(glassCss, /backdrop-filter:\s*blur/);
  assert.match(glassCss, /prefers-reduced-motion/);
  assert.match(glassCss, /\.rr-glass-aura/);
  assert.match(glassCss, /\.rr-spot/);
  assert.equal(/https?:\/\//i.test(glassCss), false, "Glass CSS must not depend on external CDNs");

  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(glassJs), false, "Glass JS must not use native dialogs");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(glassJs), false, "Glass JS must never store secrets in localStorage");
  assert.equal(/on(click|change|input)=/i.test(glassJs), false, "Glass JS must never inject inline event handlers");
});

test("v3.9.3 hotfix: dropdown stacking context elevation & premium glass header docks are present", () => {
  const glassCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.css"), "utf8");
  const glassJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.js"), "utf8");

  assert.ok(glassCss.includes(".device-switcher:has(.rr-select.open)"), "CSS must elevate device-switcher when dropdown is open");
  assert.ok(glassCss.includes(".rr-layer-top"), "CSS must provide .rr-layer-top fallback for dropdown stacking");
  assert.ok(glassCss.includes(".rr-hdr-telemetry") && glassCss.includes(".rr-hdr-tools"), "CSS must style premium header docks");
  assert.ok(glassJs.includes("upgradePremiumHeaderDocks") && glassJs.includes("syncOpenMenuLayers"), "JS must build header docks and sync open menu layers");
});

test("v3.9.4: Pro neon charts, sculpted glass fields & interactive timeline Setup Guide preserve strict CSP", () => {
  const glassCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.css"), "utf8");
  const glassJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.js"), "utf8");
  const guideJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-guide.js"), "utf8");

  assert.ok(glassJs.includes("rrProNeonChart"), "Glass JS must override drawLineChart with neon telemetry renderer");
  assert.ok(glassCss.includes(".rr-chart-stats") && glassCss.includes("#mpHint") && glassCss.includes(".rr-timeline"), "Glass CSS must style chart stat pills, mpHint badge & tutorial timeline");
  assert.ok(guideJs.includes("renderTimelineStep") && guideJs.includes("buildShowcase") && guideJs.includes("data-guide-done"), "Setup Guide must render interactive timeline, visual showcase mockups & completion tracking");
  assert.equal(/on(click|change|input)=/i.test(guideJs), false, "Setup Guide must never inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(guideJs), false, "Setup Guide must never store secrets in localStorage");
});

