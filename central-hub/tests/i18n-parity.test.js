"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const LOCALES_DIR = path.join(__dirname, "..", "public", "locales");
const REQUIRED_LANGS = ["en", "hi", "es", "fr", "de", "pt", "ar", "ja", "ko", "zh", "ru", "id", "tr", "sw"];

function extractVars(str) {
  const matches = String(str).match(/\{\{(\w+)\}\}/g) || [];
  return Array.from(new Set(matches)).sort();
}

test("Web i18n parity: all 14 locale JSON files match en.json keys, placeholders, non-empty values, and ar RTL", () => {
  const enPath = path.join(LOCALES_DIR, "en.json");
  assert.ok(fs.existsSync(enPath), "en.json must exist");
  const en = JSON.parse(fs.readFileSync(enPath, "utf8"));
  const enKeys = Object.keys(en).filter((k) => k !== "_meta").sort();
  assert.ok(enKeys.length >= 60, "Expected comprehensive locale dictionary, got " + enKeys.length);

  for (const code of REQUIRED_LANGS) {
    const filePath = path.join(LOCALES_DIR, code + ".json");
    assert.ok(fs.existsSync(filePath), "Missing locale file: " + code + ".json");
    const loc = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.ok(loc._meta && loc._meta.code === code, code + " missing valid _meta.code");
    assert.ok(loc._meta.nativeName && loc._meta.nativeName.trim().length > 0, code + " missing nativeName");
    assert.equal(loc._meta.dir, code === "ar" ? "rtl" : "ltr", code + " has wrong dir flag");

    const locKeys = Object.keys(loc).filter((k) => k !== "_meta").sort();
    assert.deepEqual(locKeys, enKeys, "Key mismatch in " + code + ".json");

    for (const k of enKeys) {
      assert.equal(typeof loc[k], "string", code + ":" + k + " must be a string");
      assert.ok(loc[k].trim().length > 0, code + ":" + k + " must not be empty");
      assert.deepEqual(
        extractVars(loc[k]),
        extractVars(en[k]),
        "Placeholder mismatch in " + code + ":" + k + " (expected " + JSON.stringify(extractVars(en[k])) + ")"
      );
    }
  }
});

test("Web i18n bootstrap script is CSP-safe (no eval/new Function)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "i18n.js"), "utf8");
  assert.equal(/\beval\s*\(/.test(src), false, "i18n.js must not call eval");
  assert.equal(/\bnew\s+Function\b/.test(src), false, "i18n.js must not use new Function");
  assert.ok(src.includes("document.documentElement.dir = meta.dir"));
  assert.ok(src.includes("/api/auth/preferences"));
});
