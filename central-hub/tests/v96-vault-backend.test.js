"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  FLAG_REGISTRY, findFlagDef, applyFlagValue, listFlags, sanitizeFlagMeta,
  isAnnouncementVisible, parseAnnouncementWindow,
  validateQuotaInput, effectiveQuotas, effectiveQuotaLimit,
  buildAuditFilter, auditCsvEscape, buildAuditCsv
} = require("../src/admin-vault-orchestrator");
const { listBridgeStatuses } = require("../src/bridge-buffer");

const SRC = path.join(__dirname, "..", "src");

// ---------- 1. Feature flags: registry, defaults, view/control mapping ----------
test("v9.6 flags: registry only gates real behavior, defaults preserve current behavior", () => {
  const keys = FLAG_REGISTRY.map((f) => f.key);
  assert.deepEqual(keys, ["maintenance_mode", "signups_disabled", "require_byo_snapshots", "announcement_enabled"]);
  // requireEmailVerification is NOT enforced anywhere; it must not be sold as a flag.
  assert.equal(keys.includes("require_email_verification"), false);
  for (const f of FLAG_REGISTRY) {
    assert.equal(f.default, false, f.key + " default must preserve today's behavior");
    assert.ok(f.label && f.description && f.field, f.key + " carries metadata");
  }
  // Empty settings -> every flag reads its default, no change metadata.
  for (const f of listFlags({})) {
    assert.equal(f.value, f.default);
    assert.equal(f.changedBy, null);
    assert.equal(f.changedAt, null);
  }
});

test("v9.6 flags: values read/write the existing settings fields (single source of truth)", () => {
  const settings = { maintenanceMode: true, signupsDisabled: false, announcement: { active: true, message: "hi" }, flagMeta: { maintenance_mode: { changedBy: "founder", changedAt: "2026-12-22T00:00:00.000Z" } } };
  const listed = Object.fromEntries(listFlags(settings).map((f) => [f.key, f]));
  assert.equal(listed.maintenance_mode.value, true);
  assert.equal(listed.maintenance_mode.changedBy, "founder");
  assert.equal(listed.announcement_enabled.value, true);

  const next = applyFlagValue(settings, "signups_disabled", true);
  assert.equal(next.signupsDisabled, true);
  assert.equal(settings.signupsDisabled, false, "applyFlagValue must not mutate the input settings");

  const annOff = applyFlagValue(settings, "announcement_enabled", false);
  assert.equal(annOff.announcement.active, false);
  assert.equal(annOff.announcement.message, "hi", "toggling the flag keeps the announcement content");
  assert.equal(settings.announcement.active, true, "original announcement untouched");
});

test("v9.6 flags: unknown flag rejected; flagMeta sanitized to registry keys", () => {
  assert.equal(findFlagDef("nope"), null);
  assert.equal(applyFlagValue({}, "nope", true), null);
  assert.equal(applyFlagValue({}, "__proto__", true), null);
  const meta = sanitizeFlagMeta({
    maintenance_mode: { changedBy: "founder", changedAt: "2026-12-22T10:00:00Z" },
    evil_flag: { changedBy: "x", changedAt: "2026-12-22T10:00:00Z" },
    signups_disabled: { changedBy: 42, changedAt: "not-a-date" }
  });
  assert.deepEqual(Object.keys(meta).sort(), ["maintenance_mode", "signups_disabled"]);
  assert.equal(meta.maintenance_mode.changedAt, "2026-12-22T10:00:00.000Z");
  assert.equal(meta.signups_disabled.changedAt, null);
  assert.deepEqual(sanitizeFlagMeta(null), {});
  assert.deepEqual(sanitizeFlagMeta("junk"), {});
});

// ---------- 2. Quota validation + effective values ----------
test("v9.6 quotas: validation bounds, null clears, junk rejected", () => {
  assert.deepEqual(validateQuotaInput({ maxNodes: 0 }).patch, { maxNodes: 0 });
  assert.deepEqual(validateQuotaInput({ maxNodes: 500, maxTokens: 1000, rateLimitPerMin: 100000 }).patch,
    { maxNodes: 500, maxTokens: 1000, rateLimitPerMin: 100000 });
  assert.deepEqual(validateQuotaInput({ maxTokens: null }).patch, { maxTokens: null }, "null clears an override");
  for (const bad of [
    {}, null, [], "x",
    { maxNodes: -1 }, { maxNodes: 501 }, { maxTokens: 1001 },
    { rateLimitPerMin: 9 }, { rateLimitPerMin: 100001 },
    { maxNodes: 1.5 }, { maxNodes: "5" }, { maxNodes: true }, { maxNodes: NaN },
    { unknownField: 5 }, { maxNodes: 5, bogus: 1 }
  ]) {
    assert.equal(validateQuotaInput(bad).ok, false, JSON.stringify(bad) + " must be rejected");
  }
});

test("v9.6 quotas: effective = override else global; 0 override is honored", () => {
  const settings = { maxNodesPerUser: 20, maxTokensPerUser: 60 };
  let q = effectiveQuotas({ quotas: {} }, settings);
  assert.deepEqual(q.overrides, { maxNodes: null, maxTokens: null, rateLimitPerMin: null });
  assert.deepEqual(q.effective, { maxNodes: 20, maxTokens: 60, rateLimitPerMin: 3000 });

  q = effectiveQuotas({ quotas: { maxNodes: 0, rateLimitPerMin: 500 } }, settings);
  assert.equal(q.effective.maxNodes, 0, "0 override blocks new nodes, not treated as absent");
  assert.equal(q.effective.maxTokens, 60);
  assert.equal(q.effective.rateLimitPerMin, 500);

  // Junk stored values fall back to global instead of breaking enforcement.
  q = effectiveQuotas({ quotas: { maxNodes: "lots", maxTokens: -3 } }, settings);
  assert.deepEqual(q.effective, { maxNodes: 20, maxTokens: 60, rateLimitPerMin: 3000 });
  assert.equal(effectiveQuotaLimit({ quotas: { maxTokens: 2 } }, settings, "maxTokens"), 2);
  assert.equal(effectiveQuotaLimit(null, null, "maxNodes"), 20, "defaults when settings missing");
});

// ---------- 3. Audit filter + CSV ----------
test("v9.6 audit filter: regex escaped, category/date validated, limit capped at 200", () => {
  const built = buildAuditFilter({ actor: "a.b", action: "admin_", category: "config", q: "x+y", page: "2", limit: "9999" });
  assert.equal(built.ok, true);
  assert.equal(built.filter.actor.source, "a\\.b", "actor regex metachars are literal");
  assert.equal(built.filter.category, "CONFIG");
  assert.equal(built.filter.$or[2].message.source, "x\\+y");
  assert.equal(built.limit, 200);
  assert.equal(built.page, 2);
  assert.equal(built.skip, 200);

  const ranged = buildAuditFilter({ from: "2026-12-01T00:00:00Z", to: "2026-12-22T00:00:00Z" });
  assert.equal(ranged.ok, true);
  assert.equal(ranged.filter.timestamp.$gte.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(ranged.filter.timestamp.$lte.toISOString(), "2026-12-22T00:00:00.000Z");

  assert.equal(buildAuditFilter({ category: "NOPE" }).ok, false);
  assert.equal(buildAuditFilter({ from: "garbage" }).ok, false);
  assert.equal(buildAuditFilter({ from: "2026-12-22", to: "2026-12-01" }).ok, false);
  assert.deepEqual(buildAuditFilter({}).filter, {});
  assert.equal(buildAuditFilter({ limit: "0" }).limit, 40, "limit 0 falls back to default page size");
});

test("v9.6 audit CSV: quoting, formula-injection guard, header + CRLF", () => {
  assert.equal(auditCsvEscape("plain"), "plain");
  assert.equal(auditCsvEscape('say "hi", ok'), '"say ""hi"", ok"');
  assert.equal(auditCsvEscape("line1\nline2"), '"line1\nline2"');
  assert.equal(auditCsvEscape("=2+5"), "'=2+5");
  assert.equal(auditCsvEscape("+cmd"), "'+cmd");
  assert.equal(auditCsvEscape("-cmd"), "'-cmd");
  assert.equal(auditCsvEscape("@cmd"), "'@cmd");
  assert.equal(auditCsvEscape("  =cmd"), "'  =cmd", "leading spaces do not bypass the guard");
  assert.equal(auditCsvEscape(null), "");
  assert.equal(auditCsvEscape(42), "42");

  const csv = buildAuditCsv([
    { timestamp: new Date("2026-12-22T10:00:00Z"), category: "CONFIG", action: "admin_flag_toggle", level: "warn", actor: "founder", ip: "1.2.3.4", nodeId: null, ownerId: "abc", correlationId: "adm_1", message: "=evil, \"quoted\"" }
  ]);
  const lines = csv.split("\r\n");
  assert.equal(lines[0], "timestamp,category,action,level,actor,ip,nodeId,ownerId,correlationId,message");
  assert.equal(lines[1], '2026-12-22T10:00:00.000Z,CONFIG,admin_flag_toggle,warn,founder,1.2.3.4,,abc,adm_1,"\'=evil, ""quoted"""');
  assert.equal(csv.endsWith("\r\n"), true);
  assert.equal(buildAuditCsv([]).split("\r\n").length, 2, "empty export is header only");
});

// ---------- 4. Announcement schedule window ----------
test("v9.6 announcement window: null bounds = old behavior, [startsAt, expiresAt)", () => {
  const base = { active: true, message: "hello", startsAt: null, expiresAt: null };
  const t0 = new Date("2026-12-22T12:00:00Z").getTime();
  assert.equal(isAnnouncementVisible(base, t0), true);
  assert.equal(isAnnouncementVisible({ ...base, active: false }, t0), false);
  assert.equal(isAnnouncementVisible({ ...base, message: "" }, t0), false);
  assert.equal(isAnnouncementVisible(null, t0), false);

  const win = { ...base, startsAt: "2026-12-22T10:00:00Z", expiresAt: "2026-12-22T14:00:00Z" };
  assert.equal(isAnnouncementVisible(win, new Date("2026-12-22T09:59:59Z").getTime()), false, "before start hidden");
  assert.equal(isAnnouncementVisible(win, new Date("2026-12-22T10:00:00Z").getTime()), true, "start inclusive");
  assert.equal(isAnnouncementVisible(win, new Date("2026-12-22T13:59:59Z").getTime()), true);
  assert.equal(isAnnouncementVisible(win, new Date("2026-12-22T14:00:00Z").getTime()), false, "expiry exclusive");
  assert.equal(isAnnouncementVisible({ ...base, expiresAt: "2026-12-22T11:00:00Z" }, t0), false, "expires-only works");
  assert.equal(isAnnouncementVisible({ ...base, startsAt: "2026-12-23T00:00:00Z" }, t0), false, "starts-only works");
});

test("v9.6 announcement window parse: undefined keeps current, null clears, order validated", () => {
  const cur = { startsAt: "2026-12-22T10:00:00.000Z", expiresAt: null };
  assert.deepEqual(parseAnnouncementWindow({}, cur), { startsAt: cur.startsAt, expiresAt: null },
    "older UI omitting the fields must not wipe a schedule");
  assert.deepEqual(parseAnnouncementWindow({ startsAt: null, expiresAt: "" }, cur), { startsAt: null, expiresAt: null });
  assert.deepEqual(
    parseAnnouncementWindow({ startsAt: "2026-12-22T10:00:00Z", expiresAt: "2026-12-23T10:00:00Z" }, cur),
    { startsAt: "2026-12-22T10:00:00.000Z", expiresAt: "2026-12-23T10:00:00.000Z" });
  assert.ok(parseAnnouncementWindow({ startsAt: "junk" }, cur).error);
  assert.ok(parseAnnouncementWindow({ startsAt: "2026-12-23T00:00:00Z", expiresAt: "2026-12-22T00:00:00Z" }, cur).error,
    "expires before starts rejected");
  assert.ok(parseAnnouncementWindow({ startsAt: "2026-12-22T00:00:00Z", expiresAt: "2026-12-22T00:00:00Z" }, cur).error,
    "expires == starts rejected");
});

// ---------- 5. Bridge board + route wiring (source-level, like v80/v95) ----------
test("v9.6 bridge board: listBridgeStatuses returns capped safe array", () => {
  assert.deepEqual(listBridgeStatuses(), [], "no bridges in a fresh process");
  assert.deepEqual(listBridgeStatuses(5), []);
  assert.deepEqual(listBridgeStatuses(99999), [], "cap clamps instead of throwing");
});

test("v9.6 routes: every new vault route is requireAdminVault-gated; mutations audited", () => {
  const orch = fs.readFileSync(path.join(SRC, "admin-vault-orchestrator.js"), "utf8");
  for (const route of [
    'app.get("/api/_sys/v/flags", requireAdminVault,',
    'app.post("/api/_sys/v/flags/:key", requireAdminVault,',
    'app.get("/api/_sys/v/users/:userId/quotas", requireAdminVault,',
    'app.post("/api/_sys/v/users/:userId/quotas", requireAdminVault,',
    'app.get("/api/_sys/v/audit", requireAdminVault,',
    'app.get("/api/_sys/v/audit/export.csv", requireAdminVault,',
    'app.get("/api/_sys/v/bridge-board", requireAdminVault,'
  ]) assert.ok(orch.includes(route), "missing gated route: " + route);
  for (const action of ["admin_flag_toggle", "admin_set_user_quotas", "admin_audit_export"]) {
    assert.ok(orch.includes('action: "' + action + '"'), "missing audit action " + action);
  }
  assert.ok(orch.includes("flagMeta: sanitizeFlagMeta(v.flagMeta)"), "flagMeta must reload on startup");
  assert.ok(orch.includes("liveBridges: listBridgeStatuses(100)"), "overview bridgeBoard carries liveBridges");
  assert.ok(orch.includes('app.get("/api/_sys/v/logs", requireAdminVault,'), "existing logs route unchanged");
});

test("v9.6 enforcement points exist in server.js; quotas field on User schema", () => {
  const server = fs.readFileSync(path.join(SRC, "server.js"), "utf8");
  assert.ok(server.includes('quotaBlock(req.user, "nodes")'), "pair-approve node quota");
  assert.ok(server.includes('quotaBlock(user, "nodes")'), "cloud bootstrap node quota");
  assert.ok((server.match(/quotaBlock\(req\.user, "tokens"\)/g) || []).length >= 2, "server token routes gated");
  assert.ok(server.includes("ORCHESTRATOR_TOKEN_CREATE_PATHS"), "orchestrator token routes gated by middleware");
  assert.ok(server.includes("create-advanced") && server.includes("quick-provision") && server.includes("quick-uri"));
  assert.ok(server.includes("clampTokenRateForUser"), "rate ceiling applied at token creation");
  const models = fs.readFileSync(path.join(SRC, "models.js"), "utf8");
  assert.ok(models.includes("quotas: { type: Schema.Types.Mixed"), "User.quotas Mixed field");
});
