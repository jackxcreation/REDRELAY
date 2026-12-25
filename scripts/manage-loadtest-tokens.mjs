#!/usr/bin/env node
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";

dns.setDefaultResultOrder("ipv4first");

const cmd = process.argv[2] || "create";
const args = process.argv.slice(3);
const getArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const HUB = String(process.env.REDRELAY_URL || "https://redrelay.onrender.com").replace(/\/+$/, "");
const NODE_ID = String(process.env.REDRELAY_NODE_ID || getArg("--node", "")).trim();
const DB = Number(process.env.REDRELAY_DB ?? getArg("--db", "31"));
const COUNT = Math.max(1, Math.min(200, Number(getArg("--count", "100"))));
const OUT = path.resolve(process.env.REDRELAY_TOKENS_FILE || ".loadtest-tokens.json");
const IDENT = String(process.env.REDRELAY_USER || "").trim();
const PASS = String(process.env.REDRELAY_PASS || "");

if (!NODE_ID) throw new Error("Set REDRELAY_NODE_ID (e.g. nd_a835fcd3aa40ef1f)");
if (!IDENT || !PASS) throw new Error("Set REDRELAY_USER and REDRELAY_PASS env vars before running");

async function fetchRetry(url, opts, tries = 4) {
  let lastErr;
  for (let t = 1; t <= tries; t++) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(45000) });
    } catch (err) {
      lastErr = err;
      const cause = err && err.cause ? (err.cause.code || err.cause.message || String(err.cause)) : err.message;
      console.warn(`  [retry ${t}/${tries}] ${url} -> ${cause}`);
      if (t < tries) await new Promise((r) => setTimeout(r, t * 3000));
    }
  }
  throw lastErr;
}

async function login() {
  const res = await fetchRetry(`${HUB}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
    body: JSON.stringify({ identifier: IDENT, password: PASS, acceptedTerms: true })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(`Login failed (${res.status}): ${data.error || "unknown"}`);
  const setCookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie") || ""];
  const sid = setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("rr_sid="));
  if (!sid) throw new Error("No rr_sid cookie returned on login");
  return sid;
}

async function api(cookie, method, p, body) {
  const res = await fetchRetry(`${HUB}${p}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "X-Requested-With": "RedRelayUI",
      "Cookie": cookie
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  const cookie = await login();
  console.log(`[OK] Logged in as ${IDENT} -> ${HUB}`);

  if (cmd === "cleanup") {
    if (!fs.existsSync(OUT)) {
      console.log("No token file found at", OUT);
      return;
    }
    const saved = JSON.parse(fs.readFileSync(OUT, "utf8"));
    const ids = (saved.tokens || []).map((t) => t.id).filter(Boolean);
    if (!ids.length) {
      console.log("No token IDs found to revoke.");
      return;
    }
    const { status, data } = await api(cookie, "POST", `/api/nodes/${encodeURIComponent(saved.nodeId || NODE_ID)}/tokens/bulk-revoke`, { tokenIds: ids });
    if (status !== 200 || !data.ok) throw new Error(`Cleanup failed (${status}): ${data.error || "unknown"}`);
    fs.unlinkSync(OUT);
    console.log(`[OK] Revoked ${data.revokedCount} load-test tokens (closed ${data.closedSockets} sockets) & deleted ${OUT}`);
    return;
  }

  if (cmd === "create") {
    const existing = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : { nodeId: NODE_ID, db: DB, tokens: [] };
    const tokens = Array.isArray(existing.tokens) ? existing.tokens : [];
    const startIdx = tokens.length + 1;
    console.log(`Creating tokens ${startIdx}..${COUNT} on node ${NODE_ID} (DB ${DB})...`);

    for (let i = startIdx; i <= COUNT; i++) {
      const pad = String(i).padStart(3, "0");
      const keyPrefix = `rrload:c${pad}:`;
      const { status, data } = await api(cookie, "POST", `/api/nodes/${encodeURIComponent(NODE_ID)}/tokens/create-advanced`, {
        name: `lt_client_${pad}`,
        allowedDbs: [DB],
        defaultDb: DB,
        role: "readwrite",
        keyPrefix,
        rateLimitPerMin: 3000,
        expiresInDays: 1,
        tags: "loadtest",
        description: "Temporary 100-client load test token"
      });

      if (status === 429) {
        console.log("  Rate limited (429), pausing 5s before retry...");
        await new Promise((r) => setTimeout(r, 5000));
        i--;
        continue;
      }
      if (status !== 200 || !data.ok) {
        fs.writeFileSync(OUT, JSON.stringify({ nodeId: NODE_ID, db: DB, tokens }, null, 2), "utf8");
        throw new Error(`Stopped at token #${i} (HTTP ${status} ${data.code || ""}): ${data.error || "unknown"}`);
      }

      tokens.push({
        id: data.token && (data.token._id || data.token.id),
        token: data.rawToken,
        uri: data.connectionUri,
        keyPrefix,
        db: DB,
        nodeId: NODE_ID
      });

      if (i % 10 === 0 || i === COUNT) {
        fs.writeFileSync(OUT, JSON.stringify({ nodeId: NODE_ID, db: DB, tokens }, null, 2), "utf8");
        console.log(`  Created ${i}/${COUNT}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    console.log(`[DONE] Saved ${tokens.length} scoped tokens to ${OUT}`);
    console.log(`Smoke URI (client 001): ${tokens[0].uri}`);
    return;
  }

  throw new Error(`Unknown command '${cmd}'. Use 'create' or 'cleanup'.`);
}

main().catch((err) => {
  const cause = err && err.cause ? ` (cause: ${err.cause.code || err.cause.message || err.cause})` : "";
  console.error("[ERR]", err.message + cause);
  process.exit(1);
});
