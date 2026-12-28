"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const EXPECTED_VERSION = "3.4.0";
const ALLOWED_SDK_PATCH_VERSIONS = ["3.4.0", "3.4.1"];

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function readJson(relPath) {
  return JSON.parse(read(relPath));
}

test("Monorepo version parity: all packages, SDKs, Android, README, and llms.txt match 3.4.x", () => {
  // Node.js manifests (redrelay-sdk allows 3.4.1 published patch release)
  assert.equal(readJson("central-hub/package.json").version, EXPECTED_VERSION, "central-hub/package.json");
  assert.equal(readJson("redrelay/package.json").version, EXPECTED_VERSION, "redrelay/package.json");
  const sdkVersion = readJson("redrelay-sdk/package.json").version;
  assert.ok(ALLOWED_SDK_PATCH_VERSIONS.includes(sdkVersion), `redrelay-sdk/package.json (${sdkVersion})`);
  assert.match(read("redrelay-sdk/README.md"), new RegExp(`v${sdkVersion.replace(/\./g, "\\.")}`), "redrelay-sdk/README.md");

  // Python SDK
  assert.match(read("redrelay-py/pyproject.toml"), new RegExp(`^version\\s*=\\s*"${EXPECTED_VERSION}"`, "m"));
  assert.match(read("redrelay-py/redrelay_py/_version.py"), new RegExp(`__version__\\s*=\\s*"${EXPECTED_VERSION}"`));

  // Rust SDK
  assert.match(read("redrelay-rust/Cargo.toml"), new RegExp(`^version\\s*=\\s*"${EXPECTED_VERSION}"`, "m"));
  assert.match(read("redrelay-rust/src/lib.rs"), new RegExp(`pub const VERSION: &str = "${EXPECTED_VERSION}";`));

  // Java SDK
  assert.match(read("redrelay-java/pom.xml"), new RegExp(`<version>${EXPECTED_VERSION}</version>`));
  assert.match(read("redrelay-java/build.gradle"), new RegExp(`version\\s*=\\s*'${EXPECTED_VERSION}'`));
  assert.match(read("redrelay-java/src/main/java/com/redrelay/RedRelay.java"), new RegExp(`VERSION\\s*=\\s*"${EXPECTED_VERSION}"`));

  // Go SDK
  assert.match(read("redrelay-go/uri.go"), new RegExp(`const Version\\s*=\\s*"${EXPECTED_VERSION}"`));

  // Android app
  assert.match(read("android-app/app/build.gradle.kts"), new RegExp(`versionName\\s*=\\s*"${EXPECTED_VERSION}"`));

  // Metadata, README & AI docs
  assert.match(read("CITATION.cff"), new RegExp(`version:\\s*"${EXPECTED_VERSION}"`));
  assert.match(read("README.md"), new RegExp(`v${EXPECTED_VERSION}`));
  assert.match(read("llms.txt"), new RegExp(`v${EXPECTED_VERSION}`));
  assert.match(read("llms-full.txt"), new RegExp(`v${EXPECTED_VERSION}`));

  // All 13 localized READMEs exist and reference v3.4.0
  const langs = ["hi", "es", "fr", "de", "pt", "ar", "ja", "ko", "zh", "ru", "id", "tr", "sw"];
  for (const lang of langs) {
    const rel = `docs/i18n/README.${lang}.md`;
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing ${rel}`);
    assert.match(read(rel), new RegExp(`v${EXPECTED_VERSION}`), `${rel} missing v${EXPECTED_VERSION}`);
  }
});
