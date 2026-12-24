"use strict";
// v9.9: GitHub repo ownership guard + workflow drift detection.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  sanitizeGithubRepoName,
  validateGithubRepoTarget,
  assertGithubRepoOwnership,
  detectWorkflowDrift,
  buildDynamicWorkflowBundle
} = require("../src/github-orchestrator");

const orchSrc = fs.readFileSync(path.join(__dirname, "..", "src", "github-orchestrator.js"), "utf8");
const frontSrc = fs.readFileSync(path.join(__dirname, "..", "public", "redrelay-github.js"), "utf8");

test("sanitizeGithubRepoName rejects traversal / reserved / invalid names", () => {
  for (const bad of ["", "   ", ".", "..", ".hidden", "trailing.", "a..b", "repo.git", "repo.GIT", "a/b", "a b", "a\\b", "x".repeat(101)]) {
    assert.equal(sanitizeGithubRepoName(bad).ok, false, JSON.stringify(bad));
  }
});

test("sanitizeGithubRepoName accepts valid names unchanged", () => {
  for (const good of ["redrelay-cloud-runner", "my.repo_1-x", "a", "Repo123"]) {
    const r = sanitizeGithubRepoName("  " + good + "  ");
    assert.equal(r.ok, true, good);
    assert.equal(r.value, good);
  }
});

test("validateGithubRepoTarget enforces owner == authenticated account", () => {
  assert.equal(validateGithubRepoTarget({ owner: "JackX", repoName: "runner", authenticatedUsername: "jackx" }).ok, true);
  const hijack = validateGithubRepoTarget({ owner: "victim", repoName: "runner", authenticatedUsername: "jackx" });
  assert.equal(hijack.ok, false);
  assert.equal(hijack.statusCode, 403);
  assert.equal(validateGithubRepoTarget({ owner: "-bad-", repoName: "runner" }).ok, false);
  assert.equal(validateGithubRepoTarget({ owner: "jackx", repoName: ".." }).statusCode, 400);
});

test("ownership: mismatched owner and no-write permissions rejected", () => {
  const base = { size: 10, description: "RedRelay runner", owner: { login: "someoneelse" } };
  assert.equal(assertGithubRepoOwnership(base, "jackx", { workflowExists: true }).ok, false);
  const noWrite = { size: 10, description: "RedRelay runner", owner: { login: "jackx" }, permissions: { admin: false, push: false } };
  const v = assertGithubRepoOwnership(noWrite, "jackx", { workflowExists: true });
  assert.equal(v.ok, false);
  assert.equal(v.statusCode, 403);
});

test("ownership: minimal mocked repo without permissions is accepted when managed", () => {
  const minimal = { size: 5, description: "RedRelay CI Cache Verification & Cloud Runner", owner: { login: "jackx" } };
  assert.equal(assertGithubRepoOwnership(minimal, "jackx", {}).ok, true);
});

test("ownership: non-empty unrelated repo without workflow rejected", () => {
  const unrelated = { size: 4096, description: "my personal website", owner: { login: "jackx" }, permissions: { push: true } };
  const v = assertGithubRepoOwnership(unrelated, "jackx", { workflowExists: false });
  assert.equal(v.ok, false);
  assert.equal(v.statusCode, 409);
  assert.match(v.error, /dedicated RedRelay runner/);
});

test("ownership: empty repo and existing RedRelay-managed repo accepted", () => {
  assert.equal(assertGithubRepoOwnership({ size: 0, owner: { login: "jackx" } }, "jackx", { workflowExists: false }).ok, true);
  assert.equal(assertGithubRepoOwnership({ size: 99, owner: { login: "jackx" } }, "jackx", { workflowExists: true }).ok, true);
  assert.equal(assertGithubRepoOwnership({ size: 99, description: "x", topics: ["redrelay"], owner: { login: "jackx" } }, "jackx", { workflowExists: false }).ok, true);
  assert.equal(assertGithubRepoOwnership({ size: 99, owner: { login: "jackx" } }, "jackx", { isNewlyCreated: true }).ok, true);
});

function bundle(over) {
  return buildDynamicWorkflowBundle(Object.assign({
    hubUrl: "https://redrelay.onrender.com",
    slotId: "a",
    runtimeMin: 120,
    rotationIndex: 0,
    profileId: "cache-bench",
    runnerMemory: "1gb"
  }, over || {}));
}
function drift(remoteYml, remoteVerify, over) {
  const b = bundle();
  return detectWorkflowDrift(Object.assign({
    remoteWorkflowYml: remoteYml,
    remoteVerifyJs: remoteVerify,
    expectedBundle: b,
    hubUrl: "https://redrelay.onrender.com",
    pinnedPkg: b.pinnedPkg,
    runnerMemoryOverride: "1gb",
    preferredProfile: "cache-bench"
  }, over || {}));
}

test("drift: matching YAML with different runTag is not drift", () => {
  const b = bundle();
  const yml = b.yml.replace(/rev-\d+-[a-z0-9]+/g, "rev-99-zzzzzz");
  const verify = b.testScript.replace(/rev-\d+-[a-z0-9]+/g, "rev-99-zzzzzz");
  assert.deepEqual(drift(yml, verify), { drifted: false, reasons: [] });
});

test("drift: missing YAML and missing ci-verify detected", () => {
  assert.ok(drift("", bundle().testScript).reasons.includes("workflow_missing"));
  assert.ok(drift(bundle().yml, "").reasons.includes("ci_verify_missing"));
});

test("drift: wrong pinned version, hub URL and memory detected", () => {
  const b = bundle();
  assert.ok(drift(b.yml.replace("redrelay@" + b.pinnedPkg, "redrelay@0.0.1"), b.testScript)
    .reasons.includes("pinned_agent_version_mismatch"));
  assert.ok(drift(b.yml.replace("https://redrelay.onrender.com", "https://evil.example.com"), b.testScript)
    .reasons.includes("hub_url_mismatch"));
  assert.ok(drift(b.yml, b.testScript, { runnerMemoryOverride: "2gb" })
    .reasons.includes("runner_memory_mismatch"));
});

test("drift: profile, slot secrets and contents:read detected", () => {
  const b = bundle();
  assert.ok(drift(b.yml.replace("(cache-bench)", "(ttl-suite)"), b.testScript)
    .reasons.includes("workflow_profile_mismatch"));
  assert.ok(drift(b.yml.replace(/REDRELAY_CLOUD_KEY_B/g, "REMOVED"), b.testScript)
    .reasons.includes("slot_secret_expressions_missing"));
  assert.ok(drift(b.yml.replace("contents: read", "contents: write"), b.testScript)
    .reasons.includes("contents_read_permission_missing"));
});

test("drift: auto profile does not flag rotating profile name", () => {
  const b = bundle();
  const r = drift(b.yml.replace("(cache-bench)", "(ttl-suite)"), "// other profile\n", { preferredProfile: "auto" });
  assert.equal(r.drifted, false);
});

test("settings: collision check + template reset on repo change (source)", () => {
  assert.match(orchSrc, /findGithubRepoCollision\(req\.user\._id, target\.owner, target\.repoName\)/);
  assert.match(orchSrc, /_id: \{ \$ne: userId \}/);
  assert.match(orchSrc, /patch\["githubIntegration\.workflowTemplateVersion"\] = 0/);
  assert.match(orchSrc, /patch\["githubIntegration\.workflowTemplatePkgVersion"\] = ""/);
  assert.match(orchSrc, /res\.status\(409\)\.json\(\{ ok: false, error: "Repository "/);
});

test("dispatch + health enforce drift (source)", () => {
  assert.match(orchSrc, /github_workflow_drift_repaired/);
  assert.match(orchSrc, /workflowDrifted/);
  assert.match(orchSrc, /driftReasons/);
  assert.match(orchSrc, /fetchRemoteWorkflowFiles\(token, owner, repoName\)/);
  assert.match(orchSrc, /assertExistingRepoSafeForWorkflow/);
});

test("frontend: dynamic Sync label, drift UI, repo validation, clean source", () => {
  assert.equal(frontSrc.includes("Sync YAML v4"), false);
  assert.match(frontSrc, /Sync YAML v" \+ \(\(statusCache && statusCache\.latestTemplateVersion\) \|\| 5\)/);
  assert.match(frontSrc, /workflowDrifted/);
  assert.match(frontSrc, /driftReasons/);
  assert.match(frontSrc, /validateGithubRepoNameClient/);
  assert.equal(/\balert\s*\(/.test(frontSrc), false);
  assert.equal(/\bconfirm\s*\(/.test(frontSrc), false);
  assert.equal(/\bprompt\s*\(/.test(frontSrc), false);
  assert.equal(/\son[a-z]+\s*=\s*["']/.test(frontSrc), false);
});

test("mojibake count is zero in touched files", () => {
  for (const src of [orchSrc, frontSrc]) {
    const count = (src.match(/[\u00e2\u00f0\u00c3]/g) || []).length;
    assert.equal(count, 0);
  }
});
