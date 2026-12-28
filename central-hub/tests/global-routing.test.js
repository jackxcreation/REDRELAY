"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createRelayRegistry, extractGeoFromHeaders, computeMedian } = require("../src/relay-registry");
const meshCrypto = require("../src/mesh-crypto");

function makeNode(registry, nodeId) {
  const kp = meshCrypto.generateX25519KeyPair();
  registry.setNodeMeshMetadata(nodeId, { meshPubKey: kp.publicKeyHex });
  return kp;
}

test("Global routing: US, EU, Africa, LATAM, Asia top-3 ranking, cross-continent fallback & geo-fencing", () => {
  let nowMs = 1_700_000_000_000;
  const registry = createRelayRegistry({ persistToDb: false, nowFn: () => nowMs });
  makeNode(registry, "nd_global_1");

  const seed = [
    { relayId: "rly_us_east", region: "us-east", continent: "NA", country: "us", rttAvgMs: 22 },
    { relayId: "rly_eu_central", region: "eu-central", continent: "EU", country: "de", rttAvgMs: 18 },
    { relayId: "rly_eu_west", region: "eu-west", continent: "EU", country: "ie", rttAvgMs: 28 },
    { relayId: "rly_af_south", region: "af-south", continent: "AF", country: "za", rttAvgMs: 180 },
    { relayId: "rly_sa_east", region: "sa-east", continent: "SA", country: "br", rttAvgMs: 45 },
    { relayId: "rly_ap_south", region: "ap-south", continent: "AS", country: "in", rttAvgMs: 32 },
    { relayId: "rly_ap_ne", region: "ap-northeast", continent: "AS", country: "jp", rttAvgMs: 25 }
  ];
  for (const r of seed) {
    registry.registerRelay({
      ...r,
      type: "official",
      approved: true,
      state: "ACTIVE",
      endpoints: { wss: "wss://" + r.relayId + ".example/relay" }
    });
  }

  const scenarios = [
    { name: "US", clientRegion: "us-east", clientCountry: "US", clientContinent: "NA", expectTop: "rly_us_east" },
    { name: "EU", clientRegion: "eu-central", clientCountry: "DE", clientContinent: "EU", expectTop: "rly_eu_central" },
    { name: "Africa", clientRegion: "af-south", clientCountry: "ZA", clientContinent: "AF", expectTop: "rly_af_south" },
    { name: "LATAM", clientRegion: "sa-east", clientCountry: "BR", clientContinent: "SA", expectTop: "rly_sa_east" },
    { name: "Asia", clientRegion: "ap-northeast", clientCountry: "JP", clientContinent: "AS", expectTop: "rly_ap_ne" }
  ];

  for (const sc of scenarios) {
    const ckp = meshCrypto.generateX25519KeyPair();
    const plan = registry.createConnectionPlan({
      principal: { ownerId: "u1", tokenId: "t1", allowedDbs: [0], role: "readwrite", relayPolicy: "auto" },
      nodeId: "nd_global_1",
      db: 0,
      clientEphemeralPubKey: ckp.publicKeyHex,
      clientRegion: sc.clientRegion,
      clientCountry: sc.clientCountry,
      clientContinent: sc.clientContinent
    });
    const t3 = plan.tiers.find((t) => t.tier === 3);
    assert.ok(t3, sc.name + " should return Tier 3");
    assert.equal(t3.relay.relayId, sc.expectTop, sc.name + " should pick nearest relay");
    assert.equal(t3.candidates.length, 3, sc.name + " should return top 3 candidates");
    assert.equal(plan.detectedContinent, sc.clientContinent);
  }

  // Cross-continent fallback when local continent (OC) has zero relays
  const ckpOc = meshCrypto.generateX25519KeyPair();
  const ocPlan = registry.createConnectionPlan({
    principal: { ownerId: "u1", tokenId: "t1", allowedDbs: [0], role: "readwrite", relayPolicy: "auto" },
    nodeId: "nd_global_1",
    db: 0,
    clientEphemeralPubKey: ckpOc.publicKeyHex,
    clientRegion: "oc-east",
    clientCountry: "AU",
    clientContinent: "OC"
  });
  const ocT3 = ocPlan.tiers.find((t) => t.tier === 3);
  assert.equal(ocT3.crossContinentFallback, true, "OC with no local relay should flag crossContinentFallback");
  assert.equal(ocT3.candidates.length, 3);

  // Strict allowedContinents geo-fence (EU only)
  const ckpEu = meshCrypto.generateX25519KeyPair();
  const euFence = registry.createConnectionPlan({
    principal: { ownerId: "u1", tokenId: "t_eu", allowedDbs: [0], role: "readwrite", relayPolicy: "auto", allowedContinents: ["EU"] },
    nodeId: "nd_global_1",
    db: 0,
    clientEphemeralPubKey: ckpEu.publicKeyHex,
    clientRegion: "us-east",
    clientCountry: "US",
    clientContinent: "NA"
  });
  const euFenceT3 = euFence.tiers.find((t) => t.tier === 3);
  assert.ok(euFenceT3.candidates.length > 0 && euFenceT3.candidates.every((r) => r.continent === "EU"), "All candidates must be inside EU geo-fence");

  // Strict allowedCountries geo-fence matching ZERO relays blocks Tier 3 (never leaks out-of-region!)
  const ckpNo = meshCrypto.generateX25519KeyPair();
  const blocked = registry.createConnectionPlan({
    principal: { ownerId: "u1", tokenId: "t_ch", allowedDbs: [0], role: "readwrite", relayPolicy: "auto", allowedCountries: ["CH"] },
    nodeId: "nd_global_1",
    db: 0,
    clientEphemeralPubKey: ckpNo.publicKeyHex,
    clientCountry: "CH",
    clientContinent: "EU"
  });
  assert.equal(blocked.geoFenceBlocked, true);
  assert.equal(blocked.tiers.find((t) => t.tier === 3).geoFenceBlocked, true);
  assert.equal(blocked.tiers.find((t) => t.tier === 3).candidates.length, 0);

  // Coarse IP header extraction (never GPS)
  const geo = extractGeoFromHeaders({ "cf-ipcountry": "NG", "cf-iplatitude": "6.5244", "cf-iplongitude": "3.3792" });
  assert.equal(geo.country, "NG");
  assert.equal(geo.continent, "AF");
  assert.equal(geo.lat, 6.5);
  assert.equal(geo.lon, 3.4);
  assert.equal(computeMedian([175, 180, 182, 179, 250]), 180);

  // Dynamic rolling baseline RTT: Africa 180ms-baseline node stays ACTIVE at 210ms, drains only on sustained spike > max(2.5*180=450, 270) = 450ms!
  for (const s of [175, 180, 182, 179, 181]) {
    nowMs += 1000;
    const hb = registry.handleHeartbeat("rly_af_south", { rttAvgMs: s });
    assert.equal(hb.relay.relayState, "ACTIVE");
  }
  assert.equal(registry._relaysById.get("rly_af_south").baselineRttMs, 180);
  // Moderate jump to 260ms stays ACTIVE
  nowMs += 5000;
  assert.equal(registry.handleHeartbeat("rly_af_south", { rttAvgMs: 260 }).relay.relayState, "ACTIVE");
  // Sustained spike to 520ms (> 450ms) for 3s drains cleanly
  nowMs += 1000;
  assert.equal(registry.handleHeartbeat("rly_af_south", { rttAvgMs: 520 }).relay.relayState, "ACTIVE");
  nowMs += 3100;
  const drained = registry.handleHeartbeat("rly_af_south", { rttAvgMs: 520 });
  assert.equal(drained.relay.relayState, "DRAINING");
  void crypto;
});
