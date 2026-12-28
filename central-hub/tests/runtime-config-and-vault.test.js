"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("http");

const runtimeConfig = require("../src/runtime-config");
const {
  isFounderEligible,
  createVaultTokenStore,
  attachAdminCommandCenterRoutes
} = require("../src/admin-command-center");

describe("Live Runtime Config Engine (DB > ENV > Default)", () => {
  const savedEnv = {};

  beforeEach(() => {
    runtimeConfig.clearOverridesForTest();
    savedEnv.MAX_WS_PER_TOKEN = process.env.MAX_WS_PER_TOKEN;
    savedEnv.MAX_PENDING_PER_NODE = process.env.MAX_PENDING_PER_NODE;
    delete process.env.MAX_WS_PER_TOKEN;
    delete process.env.MAX_PENDING_PER_NODE;
  });

  afterEach(() => {
    runtimeConfig.clearOverridesForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("enforces DB > ENV > Default precedence and supports Reset to Default with audit diff", async () => {
    const audits = [];
    runtimeConfig.init({ onAudit: (ev) => audits.push(ev) });

    // 1. Default
    assert.equal(runtimeConfig.resolve("maxWsPerToken").source, "default");
    assert.equal(runtimeConfig.get("maxWsPerToken"), 20);

    // 2. ENV overrides default
    process.env.MAX_WS_PER_TOKEN = "45";
    assert.equal(runtimeConfig.resolve("maxWsPerToken").source, "env");
    assert.equal(runtimeConfig.get("maxWsPerToken"), 45);

    // 3. DB override beats ENV
    const res = await runtimeConfig.set("maxWsPerToken", 80, { actor: "founder_test", persist: false });
    assert.equal(res.oldValue, 45);
    assert.equal(res.newValue, 80);
    assert.equal(runtimeConfig.resolve("maxWsPerToken").source, "db");
    assert.equal(runtimeConfig.get("maxWsPerToken"), 80);

    // 4. Reset reverts to ENV (45)
    const rst = await runtimeConfig.reset("maxWsPerToken", { actor: "founder_test", persist: false });
    assert.equal(rst.oldValue, 80);
    assert.equal(rst.newValue, 45);
    assert.equal(rst.source, "env");

    // 5. Bounds check rejects invalid values
    await assert.rejects(() => runtimeConfig.set("maxPendingPerNode", 5, { persist: false }), /between 20 and 5000/);

    // 6. Audit captured both changes with old -> new
    assert.equal(audits.length, 2);
    assert.equal(audits[0].action, "runtime_config_updated");
    assert.equal(audits[1].action, "runtime_config_reset");
  });
});

describe("Tamper-Proof Founder Admin Vault Auth", () => {
  const prevEmails = process.env.FOUNDER_ADMIN_EMAILS;
  const prevSecret = process.env.ADMIN_VAULT_SECRET;

  beforeEach(() => {
    process.env.FOUNDER_ADMIN_EMAILS = "founder@redrelay.io";
    process.env.ADMIN_VAULT_SECRET = "super-secret-vault-passphrase-12345";
  });

  afterEach(() => {
    if (prevEmails === undefined) delete process.env.FOUNDER_ADMIN_EMAILS;
    else process.env.FOUNDER_ADMIN_EMAILS = prevEmails;
    if (prevSecret === undefined) delete process.env.ADMIN_VAULT_SECRET;
    else process.env.ADMIN_VAULT_SECRET = prevSecret;
  });

  it("checks founder eligibility strictly on server", () => {
    assert.equal(isFounderEligible({ email: "founder@redrelay.io", username: "f" }), true);
    assert.equal(isFounderEligible({ email: "other@example.com", username: "bob" }), false);
    assert.equal(isFounderEligible({ email: "founder@redrelay.io", suspended: true }), false);
  });

  it("rejects non-founder (403), missing/invalid token (401), and locks out after 5 failed unlocks", async () => {
    const app = express();
    app.use(express.json());
    const users = {
      founder: { _id: "u_founder", username: "founder", email: "founder@redrelay.io" },
      regular: { _id: "u_regular", username: "regular", email: "user@example.com" }
    };
    const vaultStore = createVaultTokenStore(60_000);
    attachAdminCommandCenterRoutes(app, {
      User: { find: () => ({ select: () => ({ limit: () => ({ lean: async () => Object.values(users) }) }) }) },
      Node: {},
      ApiToken: {},
      AuditLog: {},
      SystemConfig: null,
      resolveSessionUser: async (req) => {
        const who = req.headers["x-test-user"];
        return who && users[who] ? { user: users[who] } : null;
      },
      activeNodes: new Map(),
      vaultStore
    });

    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    async function call(method, path, headers = {}, body = null) {
      const resp = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: resp.status, json: await resp.json() };
    }

    try {
      // Non-founder rejected 403
      const nonFounder = await call("POST", "/api/admin/vault/unlock", { "x-test-user": "regular" }, { vaultSecret: process.env.ADMIN_VAULT_SECRET });
      assert.equal(nonFounder.status, 403);

      // Missing X-Vault-Token rejected 401
      const noTok = await call("GET", "/api/admin/overview", { "x-test-user": "founder" });
      assert.equal(noTok.status, 401);

      // 4 bad unlocks -> 403, 5th -> 429 lockout
      for (let i = 0; i < 4; i++) {
        const bad = await call("POST", "/api/admin/vault/unlock", { "x-test-user": "founder" }, { vaultSecret: "wrong-secret" });
        assert.equal(bad.status, 403);
      }
      const fifth = await call("POST", "/api/admin/vault/unlock", { "x-test-user": "founder" }, { vaultSecret: "wrong-secret" });
      assert.equal(fifth.status, 429);

      // Even correct secret is blocked while locked out!
      const whileLocked = await call("POST", "/api/admin/vault/unlock", { "x-test-user": "founder" }, { vaultSecret: process.env.ADMIN_VAULT_SECRET });
      assert.equal(whileLocked.status, 429);
    } finally {
      srv.close();
    }
  });

  it("allows valid founder unlock -> overview -> lock invalidates token immediately", async () => {
    const app = express();
    app.use(express.json());
    const founder = { _id: "u_founder_ok", username: "founder", email: "founder@redrelay.io" };
    attachAdminCommandCenterRoutes(app, {
      User: {}, Node: {}, ApiToken: {}, AuditLog: {}, SystemConfig: null,
      resolveSessionUser: async () => ({ user: founder }),
      activeNodes: new Map()
    });
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    try {
      const unlock = await fetch(`http://127.0.0.1:${port}/api/admin/vault/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vaultSecret: process.env.ADMIN_VAULT_SECRET })
      });
      assert.equal(unlock.status, 200);
      const uJson = await unlock.json();
      assert.ok(uJson.vaultToken);

      const ovOk = await fetch(`http://127.0.0.1:${port}/api/admin/overview`, {
        headers: { "X-Vault-Token": uJson.vaultToken }
      });
      assert.equal(ovOk.status, 200);

      // Lock immediately invalidates token
      await fetch(`http://127.0.0.1:${port}/api/admin/vault/lock`, {
        method: "POST",
        headers: { "X-Vault-Token": uJson.vaultToken }
      });
      const afterLock = await fetch(`http://127.0.0.1:${port}/api/admin/overview`, {
        headers: { "X-Vault-Token": uJson.vaultToken }
      });
      assert.equal(afterLock.status, 401);
    } finally {
      srv.close();
    }
  });
});
