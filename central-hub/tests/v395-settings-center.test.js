"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { sanitizeUserPreferences } = require("../src/server");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v3.9.5: sanitizeUserPreferences whitelists themes, accents, FX & motion booleans safely", () => {
  const clean = sanitizeUserPreferences({
    theme: "light",
    accent: "violet",
    glassFx: "lite",
    cardTilt: false,
    pointerSpotlight: false,
    buttonRipple: true,
    tabAnimations: false,
    compactDensity: true,
    defaultConsistency: "eventual",
    injectedAdmin: true
  });
  assert.equal(clean.theme, "light");
  assert.equal(clean.accent, "violet");
  assert.equal(clean.glassFx, "lite");
  assert.equal(clean.cardTilt, false);
  assert.equal(clean.pointerSpotlight, false);
  assert.equal(clean.compactDensity, true);
  assert.equal(clean.defaultConsistency, "eventual");
  assert.equal(clean.injectedAdmin, undefined);

  // Invalid accent/theme fall back to safe defaults
  const fallback = sanitizeUserPreferences({ theme: "neon", accent: "hacked", glassFx: "ultra" });
  assert.equal(fallback.theme, "dark");
  assert.equal(fallback.accent, "coral");
  assert.equal(fallback.glassFx, "full");
});

test("v3.9.5: Settings Command Center assets exist, wire into index.html & preserve strict CSP", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const setJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-settings.js"), "utf8");
  const glassCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.css"), "utf8");
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");

  assert.ok(indexHtml.includes('src="/redrelay-settings.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(srvSrc.includes('"/api/user/preferences"') && srvSrc.includes('"/api/nodes/:nodeId/settings"'));
  assert.ok(glassCss.includes(".rr-switch") && glassCss.includes(".rr-set-shell") && glassCss.includes('[data-accent="cyan"]'));
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(setJs), false);
  assert.equal(/on(click|change|input)=/i.test(setJs), false);
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(setJs), false);
});
