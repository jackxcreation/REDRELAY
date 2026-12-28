"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MeshClient, happyEyeballsRace } = require("../src/mesh-client");

test("RTT probe race: 2nd geographically closest relay wins when real RTT is lower", async () => {
  const client = new MeshClient({
    baseUrl: "https://hub1.example",
    bootstrapHubUrls: ["https://hub2.example", "https://hub3.example"],
    token: "jrt_test",
    silent: true,
    probeRelayFn: async (relay) => {
      if (relay.relayId === "rly_geo_first") return 190;
      if (relay.relayId === "rly_geo_second") return 28;
      return 120;
    }
  });

  const candidates = [
    { relayId: "rly_geo_first", endpoints: { wss: "wss://first.example/relay" } },
    { relayId: "rly_geo_second", endpoints: { wss: "wss://second.example/relay" } },
    { relayId: "rly_geo_third", endpoints: { wss: "wss://third.example/relay" } }
  ];
  const ordered = await client._raceCandidateRelays(candidates, 300);
  assert.equal(ordered[0].relayId, "rly_geo_second");
  assert.equal(ordered[1].relayId, "rly_geo_third");
  assert.equal(ordered[2].relayId, "rly_geo_first");
});

test("Happy Eyeballs (RFC 8305): IPv4-only fallback wins cleanly after 150ms stagger without waiting for IPv6 timeout", async () => {
  const t0 = Date.now();
  const out = await happyEyeballsRace({
    ipv6Attempt: () => new Promise(() => {}), // hangs (IPv4-only carrier drops v6 SYN)
    ipv4Attempt: async () => "connected-v4",
    staggerMs: 150,
    timeoutMs: 1200
  });
  const elapsed = Date.now() - t0;
  assert.equal(out.family, "ipv4");
  assert.equal(out.result, "connected-v4");
  assert.ok(elapsed >= 130 && elapsed < 500, "Expected ~150ms IPv4 fallback, got " + elapsed + "ms");
});

test("bootstrapHubUrls failover rotates to backup hub on 503", async () => {
  const called = [];
  const client = new MeshClient({
    baseUrl: "https://hub1.example",
    bootstrapHubUrls: ["https://hub2.example"],
    token: "jrt_test",
    silent: true,
    fetch: async (url) => {
      called.push(url);
      if (url.startsWith("https://hub1.example")) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: "overloaded" }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, routeId: "rt_1", tiers: [] }) };
    }
  });
  const plan = await client.requestRoutePlan([]);
  assert.equal(plan.ok, true);
  assert.equal(called.length, 2);
  assert.ok(called[0].startsWith("https://hub1.example"));
  assert.ok(called[1].startsWith("https://hub2.example"));
  assert.equal(client.baseUrl, "https://hub2.example");
});
