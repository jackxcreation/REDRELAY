"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.1 Flagship Auth: login.html & signup.html mirror landing page with strict CSP, HD SVGs & all legacy IDs", () => {
  const loginHtml = fs.readFileSync(path.join(PUBLIC_DIR, "login.html"), "utf8");
  const signupHtml = fs.readFileSync(path.join(PUBLIC_DIR, "signup.html"), "utf8");
  const authCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-auth-pro.css"), "utf8");
  const authProJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-auth-pro.js"), "utf8");
  const authV5Js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-auth-v5.js"), "utf8");

  for (const [page, html, svgAsset] of [
    ["login.html", loginHtml, "auth-login-hero.svg"],
    ["signup.html", signupHtml, "auth-signup-hero.svg"]
  ]) {
    assert.ok(html.includes('href="/redrelay-glass.css"'), page + " must keep redrelay-glass.css");
    assert.ok(html.includes('src="/redrelay-glass.js"'), page + " must keep redrelay-glass.js");
    assert.ok(html.includes('href="/redrelay-auth-pro.css"'), page + " must load redrelay-auth-pro.css");
    assert.ok(html.includes('src="/redrelay-auth-pro.js"'), page + " must load redrelay-auth-pro.js");
    assert.ok(html.includes("/assets/" + svgAsset), page + " must embed /assets/" + svgAsset);
    assert.ok(html.includes('id="authNetCanvas"'), page + " must render particle network canvas");
    assert.ok(html.includes('id="apHealthPill"'), page + " must render live Hub health badge");
    assert.ok(html.includes('id="authSuccessOverlay"'), page + " must render success transition overlay");
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, page + " must have zero inline scripts");
    assert.equal(/on(click|change|input|submit|keydown)=/i.test(html), false, page + " must have zero inline handlers");
    const svgSrc = fs.readFileSync(path.join(PUBLIC_DIR, "assets", svgAsset), "utf8");
    assert.ok(svgSrc.includes("<svg") && svgSrc.includes("</svg>"), "Invalid SVG: " + svgAsset);
  }

  // Required auth form & accessibility invariants
  assert.ok(loginHtml.includes('id="v5LoginForm"') && loginHtml.includes('data-toggle-pw="loginPassword"') && loginHtml.includes('href="/signup"'));
  assert.ok(signupHtml.includes('id="v5SignupForm"') && signupHtml.includes('id="pwMeterBars"') && signupHtml.includes('id="genStrongPwBtn"') && signupHtml.includes('href="/login"'));

  // CSS & JS security invariants
  assert.equal(/https?:\/\//i.test(authCss), false, "redrelay-auth-pro.css must not use external CDNs");
  assert.match(authCss, /prefers-reduced-motion/);
  for (const [name, src] of [["authProJs", authProJs], ["authV5Js", authV5Js]]) {
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(src), false, name + " must not use native dialogs");
    assert.equal(/on(click|change|input)=/i.test(src), false, name + " must not inject inline event handlers");
    assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(src), false, name + " must never store secrets in localStorage");
  }
  assert.match(authV5Js, /X-Requested-With":\s*"RedRelayUI"/);
  assert.match(authV5Js, /credentials:\s*"same-origin"/);
  assert.ok(authV5Js.includes("crypto.getRandomValues"), "Strong password generator must use CSPRNG");
});
