"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const SRC_DIR = path.join(__dirname, "..", "src");

test("v8.2 Legal Pages, Login/Signup Consent, Forgot Password & Account Self-Delete: strict CSP & wiring", () => {
  const srv = fs.readFileSync(path.join(SRC_DIR, "server.js"), "utf8");
  const models = fs.readFileSync(path.join(SRC_DIR, "models.js"), "utf8");
  const loginHtml = fs.readFileSync(path.join(PUBLIC_DIR, "login.html"), "utf8");
  const signupHtml = fs.readFileSync(path.join(PUBLIC_DIR, "signup.html"), "utf8");
  const privacyHtml = fs.readFileSync(path.join(PUBLIC_DIR, "privacy.html"), "utf8");
  const termsHtml = fs.readFileSync(path.join(PUBLIC_DIR, "terms.html"), "utf8");
  const legalCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-legal.css"), "utf8");
  const authLegalJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-auth-legal.js"), "utf8");
  const accSelfJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-account-self.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

  for (const r of [
    '"/api/auth/forgot-password"',
    '"/api/auth/reset-password"',
    '"/api/auth/delete-account"',
    '"/privacy-policy"',
    '"/terms-and-conditions"'
  ]) {
    assert.ok(srv.includes(r), "server.js missing route: " + r);
  }
  assert.ok(models.includes("legalAcceptedAt:") && models.includes("passwordReset:"));

  assert.ok(loginHtml.includes('id="loginLegalChk"') && loginHtml.includes('id="openForgotPwBtn"') && loginHtml.includes('href="/terms"') && loginHtml.includes('href="/privacy"'));
  assert.ok(signupHtml.includes('id="suLegalChk"') && signupHtml.includes('href="/terms"') && signupHtml.includes('href="/privacy"'));
  assert.ok(indexHtml.includes("/redrelay-account-self.js"));
  assert.ok(privacyHtml.includes("BYO MongoDB") && privacyHtml.includes("Delete My Account") === false && privacyHtml.includes("Permanent Self-Delete"));
  assert.ok(termsHtml.includes("Proprietary Use-Only License") && termsHtml.includes("AS IS"));

  assert.equal(/https?:\/\//i.test(legalCss), false, "redrelay-legal.css must have zero external CDNs");
  assert.match(legalCss, /prefers-reduced-motion/);

  for (const [name, html] of [["privacy.html", privacyHtml], ["terms.html", termsHtml], ["login.html", loginHtml], ["signup.html", signupHtml]]) {
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, name + " must have zero inline scripts");
    assert.equal(/on(click|change|input|submit|keydown)=/i.test(html), false, name + " must have zero inline handlers");
  }
  for (const [name, js] of [["redrelay-auth-legal.js", authLegalJs], ["redrelay-account-self.js", accSelfJs]]) {
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, name + " must not use native dialogs");
    assert.equal(/on(click|change|input)=/i.test(js), false, name + " must not inject inline event handlers");
    assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, name + " must not store secrets in localStorage");
  }
});
