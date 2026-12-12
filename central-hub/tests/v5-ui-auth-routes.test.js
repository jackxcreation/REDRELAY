"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { sanitizeNextPath } = require("../src/server");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("V5 Auth Redirects: sanitizeNextPath allows safe internal paths and blocks open redirects", () => {
  assert.equal(sanitizeNextPath("/console"), "/console");
  assert.equal(sanitizeNextPath("/console?tab=browser"), "/console?tab=browser");
  assert.equal(sanitizeNextPath("/pair?code=RR-1234-ABCD"), "/pair?code=RR-1234-ABCD");
  assert.equal(sanitizeNextPath("/dashboard"), "/dashboard");

  // External & protocol-relative attacks MUST be neutralized to /console
  assert.equal(sanitizeNextPath("https://evil.example.com"), "/console");
  assert.equal(sanitizeNextPath("http://evil.example.com/phish"), "/console");
  assert.equal(sanitizeNextPath("//evil.example.com"), "/console");
  assert.equal(sanitizeNextPath("/\\evil.example.com"), "/console");
  assert.equal(sanitizeNextPath("javascript:alert(1)"), "/console");
  assert.equal(sanitizeNextPath("/unknown-route"), "/console");
  assert.equal(sanitizeNextPath(""), "/console");
});

test("V5 Assets: Dedicated /login, /signup, stylesheet & scripts exist and preserve CSP/security invariants", () => {
  const loginHtml = fs.readFileSync(path.join(PUBLIC_DIR, "login.html"), "utf8");
  const signupHtml = fs.readFileSync(path.join(PUBLIC_DIR, "signup.html"), "utf8");
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const v5Css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-v5.css"), "utf8");
  const v5Js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-v5.js"), "utf8");
  const authJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-auth-v5.js"), "utf8");

  assert.match(loginHtml, /id="v5LoginForm"/);
  assert.match(loginHtml, /data-toggle-pw="loginPassword"/);
  assert.match(loginHtml, /href="\/signup"/);
  assert.match(signupHtml, /id="v5SignupForm"/);
  assert.match(signupHtml, /id="pwMeterBars"/);
  assert.match(signupHtml, /href="\/login"/);

  assert.match(indexHtml, /redrelay-v5\.css/);
  assert.match(indexHtml, /redrelay-v5\.js/);
  assert.match(v5Css, /prefers-reduced-motion/);

  // Security & UX invariants across all V5 JS assets
  for (const [name, src] of [["v5Js", v5Js], ["authJs", authJs]]) {
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(src), false, name + " must not use native browser dialogs");
    assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(src), false, name + " must never store credentials in localStorage");
  }

  // CSRF header strictly enforced on auth calls
  assert.match(authJs, /X-Requested-With":\s*"RedRelayUI"/);
  assert.match(authJs, /credentials:\s*"same-origin"/);

  // Critical legacy DOM IDs preserved in console index.html
  const criticalIds = [
    "consoleView", "sidebar", "navMenu", "nodeSelect", "pairView",
    "tab-overview", "tab-perf", "tab-devices", "tab-browser", "tab-cli",
    "tab-dbs", "tab-apps", "tab-alerts", "tab-backups", "tab-logs", "tab-settings",
    "opsChart", "memChart", "perfRttChart", "confirmModal", "cmdkModal", "toastStack",
    "tokensDirectoryCard", "setSecRedis", "setSecPrivacy", "setSecAccount", "setSecSessions"
  ];
  for (const id of criticalIds) {
    assert.ok(indexHtml.includes('id="' + id + '"'), "Missing preserved DOM id: " + id);
  }
});
