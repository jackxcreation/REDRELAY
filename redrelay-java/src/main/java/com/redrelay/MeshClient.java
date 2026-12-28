package com.redrelay;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiFunction;
import java.util.function.Supplier;

/**
 * Java 17+ 4-Tier Zero-Trust Mesh Client (LAN -> WebRTC/IPv6 -> Regional Relay RTT Race -> Hub WSS).
 */
public final class MeshClient implements AutoCloseable {
    public static final int TIER1_LAN_TIMEOUT_MS = 250;
    public static final int TIER2_WEBRTC_TIMEOUT_MS = 1500;
    public static final int TIER3_RTT_RACE_TIMEOUT_MS = 300;
    public static final int HAPPY_EYEBALLS_STAGGER_MS = 150;

    private final List<String> bootstrapHubUrls;
    private volatile String baseUrl;
    private int hubUrlIndex = 0;
    private final String token;
    private volatile String nodeId;
    private final int db;
    private final String relayPolicy;
    private final String region;
    private final String country;
    private final String state;
    private final String continent;
    private final HttpClient http;
    private final MeshCrypto.X25519KeyPair keyPair = MeshCrypto.generateX25519KeyPair();
    private final ScheduledExecutorService scheduler = Executors.newScheduledThreadPool(2, r -> {
        Thread t = new Thread(r, "redrelay-mesh");
        t.setDaemon(true);
        return t;
    });
    private final ConcurrentHashMap<String, CompletableFuture<Map<String, Object>>> pending = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Map<String, Object>> pendingPayloads = new ConcurrentHashMap<>();

    private volatile WebSocket ws;
    private volatile WebRtcTransport.PeerAdapter webrtc;
    private volatile MeshCrypto.MeshSession session;
    private volatile String hubPublicKey;
    private volatile String sessionId;
    private volatile String routeId;
    private volatile int epoch = 1;
    private volatile String targetNodePubKey;
    private volatile int activeTier = 4;
    private volatile String activeTransportTier = "TIER4_HUB_WSS";
    private volatile String activeRelayId = "hub";
    private volatile boolean migrating = false;
    private volatile boolean closed = false;
    private volatile Supplier<WebRtcTransport.PeerAdapter> webrtcFactory;
    private volatile BiFunction<Map<String, Object>, Integer, CompletableFuture<Long>> probeRelayFn;
    private final boolean silent;

    public MeshClient(String baseUrl, String token, String nodeId, int db, String relayPolicy,
                      String region, String country, String continent, List<String> bootstrapHubUrls, boolean silent) {
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        List<String> urls = new ArrayList<>();
        urls.add(this.baseUrl);
        if (bootstrapHubUrls != null) {
            for (String u : bootstrapHubUrls) {
                if (u != null && !u.trim().isEmpty()) {
                    String c = u.trim().replaceAll("/+$", "");
                    if (!urls.contains(c)) urls.add(c);
                }
            }
        }
        this.bootstrapHubUrls = urls;
        this.token = token;
        this.nodeId = nodeId == null ? "" : nodeId;
        this.db = db;
        this.relayPolicy = ("official_only".equals(relayPolicy) || "strict_two_hop".equals(relayPolicy)) ? relayPolicy : "auto";
        this.region = region == null ? "" : region;
        this.country = country == null ? "" : country;
        this.state = "";
        this.continent = continent == null ? "" : continent;
        this.silent = silent;
        this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    }

    public String activeTransportTier() { return activeTransportTier; }
    public int activeTier() { return activeTier; }
    public String publicKeyHex() { return keyPair.publicKeyHex; }
    public String sessionId() { return sessionId; }
    public void setProbeRelayFn(BiFunction<Map<String, Object>, Integer, CompletableFuture<Long>> fn) { this.probeRelayFn = fn; }
    public void setWebRtcFactory(Supplier<WebRtcTransport.PeerAdapter> factory) { this.webrtcFactory = factory; }

    public static <T> CompletableFuture<T> happyEyeballsRace(
            Supplier<CompletableFuture<T>> ipv6Attempt,
            Supplier<CompletableFuture<T>> ipv4Attempt,
            int staggerMs,
            int timeoutMs,
            ScheduledExecutorService exec) {
        CompletableFuture<T> result = new CompletableFuture<>();
        if (ipv6Attempt == null && ipv4Attempt == null) {
            result.completeExceptionally(new IllegalArgumentException("Happy Eyeballs requires at least one attempt"));
            return result;
        }
        AtomicInteger remaining = new AtomicInteger((ipv6Attempt != null ? 1 : 0) + (ipv4Attempt != null ? 1 : 0));
        var staggerFuture = new Object() { java.util.concurrent.ScheduledFuture<?> f; };

        Runnable startV4 = () -> {
            if (result.isDone() || ipv4Attempt == null) return;
            ipv4Attempt.get().whenComplete((val, err) -> {
                if (err == null) result.complete(val);
                else if (remaining.decrementAndGet() <= 0) result.completeExceptionally(err);
            });
        };

        if (ipv6Attempt != null) {
            ipv6Attempt.get().whenComplete((val, err) -> {
                if (err == null) {
                    if (staggerFuture.f != null) staggerFuture.f.cancel(false);
                    result.complete(val);
                } else {
                    if (staggerFuture.f != null && staggerFuture.f.cancel(false)) startV4.run();
                    if (remaining.decrementAndGet() <= 0) result.completeExceptionally(err);
                }
            });
            if (ipv4Attempt != null) {
                staggerFuture.f = exec.schedule(startV4, Math.max(0, staggerMs), TimeUnit.MILLISECONDS);
            }
        } else {
            startV4.run();
        }
        exec.schedule(() -> {
            if (!result.isDone()) result.completeExceptionally(new RedRelayException("Happy Eyeballs timeout", 504, "TIMEOUT"));
        }, Math.max(50, timeoutMs), TimeUnit.MILLISECONDS);
        return result;
    }

    @SuppressWarnings("unchecked")
    public Map<String, Object> requestRoutePlan(List<Map<String, Object>> rttProbes) {
        Map<String, Object> bodyMap = new LinkedHashMap<>();
        if (!nodeId.isEmpty()) bodyMap.put("nodeId", nodeId);
        bodyMap.put("db", db);
        bodyMap.put("clientEphemeralPubKey", keyPair.publicKeyHex);
        bodyMap.put("clientRegion", region);
        bodyMap.put("clientCountry", country);
        bodyMap.put("clientState", state);
        if (!continent.isEmpty()) bodyMap.put("clientContinent", continent);
        bodyMap.put("rttProbes", rttProbes != null ? rttProbes : List.of());
        bodyMap.put("relayPolicy", relayPolicy);
        String body = Json.stringify(bodyMap);

        Exception lastErr = null;
        for (int i = 0; i < bootstrapHubUrls.size(); i++) {
            int idx = (hubUrlIndex + i) % bootstrapHubUrls.size();
            String target = bootstrapHubUrls.get(idx);
            try {
                HttpRequest req = HttpRequest.newBuilder()
                        .uri(URI.create(target + "/api/mesh/route"))
                        .timeout(Duration.ofSeconds(5))
                        .header("Content-Type", "application/json")
                        .header("Authorization", "Bearer " + token)
                        .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                        .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                Map<String, Object> parsed = (Map<String, Object>) Json.parse(resp.body());
                if (resp.statusCode() >= 200 && resp.statusCode() < 300 && Boolean.TRUE.equals(parsed.get("ok"))) {
                    hubUrlIndex = idx;
                    baseUrl = target;
                    return parsed;
                }
                RedRelayException err = new RedRelayException(String.valueOf(parsed.get("error")), resp.statusCode(), "MESH_ROUTE_FAILED");
                if (resp.statusCode() >= 400 && resp.statusCode() < 500) throw err;
                lastErr = err;
            } catch (RedRelayException e) {
                throw e;
            } catch (Exception e) {
                lastErr = e;
            }
        }
        throw new RedRelayException("All bootstrapHubUrls failed", 503, "NETWORK", lastErr);
    }

    @SuppressWarnings("unchecked")
    public List<Map<String, Object>> raceCandidateRelays(List<Map<String, Object>> candidates, int timeoutMs) {
        List<Map<String, Object>> pool = new ArrayList<>();
        for (Map<String, Object> c : candidates) {
            Map<String, Object> eps = (Map<String, Object>) c.get("endpoints");
            if (eps != null && eps.get("wss") != null && !String.valueOf(eps.get("wss")).isEmpty()) {
                pool.add(c);
                if (pool.size() == 3) break;
            }
        }
        if (pool.size() <= 1) return pool;

        List<CompletableFuture<Map.Entry<Map<String, Object>, Long>>> futures = new ArrayList<>();
        for (Map<String, Object> cand : pool) {
            CompletableFuture<Map.Entry<Map<String, Object>, Long>> f;
            if (probeRelayFn != null) {
                f = probeRelayFn.apply(cand, timeoutMs)
                        .orTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                        .handle((ms, err) -> Map.entry(cand, (err == null && ms != null) ? ms : Long.MAX_VALUE));
            } else {
                String ep = String.valueOf(((Map<String, Object>) cand.get("endpoints")).get("wss"));
                String sep = ep.contains("?") ? "&" : "?";
                long t0 = System.nanoTime();
                f = http.newWebSocketBuilder()
                        .connectTimeout(Duration.ofMillis(timeoutMs))
                        .buildAsync(URI.create(ep + sep + "probe=1"), new WebSocket.Listener() {})
                        .handle((sock, err) -> {
                            long ms = (System.nanoTime() - t0) / 1_000_000L;
                            if (sock != null) sock.abort();
                            return Map.entry(cand, err == null ? ms : Long.MAX_VALUE);
                        });
            }
            futures.add(f);
        }
        CompletableFuture.allOf(futures.toArray(new CompletableFuture[0])).join();
        List<Map.Entry<Map<String, Object>, Long>> results = new ArrayList<>();
        for (CompletableFuture<Map.Entry<Map<String, Object>, Long>> f : futures) results.add(f.join());
        results.sort(Comparator.comparingLong(Map.Entry::getValue));
        List<Map<String, Object>> ordered = new ArrayList<>(results.size());
        for (Map.Entry<Map<String, Object>, Long> e : results) ordered.add(e.getKey());
        return ordered;
    }

    @SuppressWarnings("unchecked")
    public Map<String, Object> connectWithPlan(Map<String, Object> plan) {
        long t0 = System.currentTimeMillis();
        String pub = hubPublicKey != null ? hubPublicKey
                : String.valueOf(plan.get("hubPublicKeyPem") != null ? plan.get("hubPublicKeyPem") : plan.get("hubPublicKeyHex"));
        String nodePub = String.valueOf(plan.get("targetNodePubKey"));
        Map<String, Object> grant = (Map<String, Object>) plan.get("grant");
        String sig = String.valueOf(plan.get("signature"));
        MeshCrypto.GrantVerifyResult check = MeshCrypto.verifyRelaySessionGrant(
                grant, sig, pub, String.valueOf(plan.get("routeId")), keyPair.publicKeyHex, nodePub, null);
        if (!check.ok) throw new RedRelayException("Mesh MITM/grant verification failed: " + check.error, 403, check.code);

        this.hubPublicKey = pub;
        this.sessionId = String.valueOf(plan.get("sessionId"));
        this.routeId = String.valueOf(plan.get("routeId"));
        this.epoch = plan.get("epoch") instanceof Number ? ((Number) plan.get("epoch")).intValue() : 1;
        this.targetNodePubKey = nodePub;

        List<Map<String, Object>> tiers = (List<Map<String, Object>>) plan.get("tiers");
        if (tiers != null) {
            for (Map<String, Object> t : tiers) {
                String mode = String.valueOf(t.get("mode"));
                if ("lan_direct".equals(mode)) {
                    List<Map<String, Object>> lanEps = (List<Map<String, Object>>) t.get("lanEndpoints");
                    if (lanEps != null) {
                        for (Map<String, Object> ep : lanEps) {
                            try {
                                openEncryptedSocket(String.valueOf(ep.get("endpoint")), this.routeId, "lan_direct", this.epoch, grant, sig, TIER1_LAN_TIMEOUT_MS);
                                setTier("TIER1_LAN", 1, "lan_direct", System.currentTimeMillis() - t0);
                                return Map.of("mode", "lan_direct", "tier", 1, "activeTransportTier", "TIER1_LAN");
                            } catch (Exception ignored) {}
                        }
                    }
                } else if ("p2p_ipv6".equals(mode) && t.get("endpoint") != null) {
                    try {
                        openEncryptedSocket(String.valueOf(t.get("endpoint")), this.routeId, "p2p_ipv6", this.epoch, grant, sig, TIER2_WEBRTC_TIMEOUT_MS);
                        setTier("TIER2_WEBRTC_P2P", 2, "p2p_ipv6", System.currentTimeMillis() - t0);
                        return Map.of("mode", "p2p_ipv6", "tier", 2, "activeTransportTier", "TIER2_WEBRTC_P2P");
                    } catch (Exception ignored) {}
                } else if (("p2p_webrtc".equals(mode) || "webrtc_p2p".equals(mode)) && webrtcFactory != null) {
                    WebRtcTransport.PeerAdapter rtc = null;
                    try {
                        rtc = webrtcFactory.get();
                        List<String> stunUrls = (List<String>) t.get("stunUrls");
                        rtc.createOffer(stunUrls != null ? stunUrls : List.of(), this.sessionId).get(TIER2_WEBRTC_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                        rtc.waitForOpen(TIER2_WEBRTC_TIMEOUT_MS).get(TIER2_WEBRTC_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                        byte[] sharedSecret = MeshCrypto.computeX25519SharedSecret(keyPair.privateKey, MeshCrypto.decodeRaw32(targetNodePubKey, "targetNodePubKey"));
                        MeshCrypto.MeshSession nextSess = new MeshCrypto.MeshSession("client", this.routeId, this.sessionId, sharedSecret, this.epoch);
                        CompletableFuture<Void> hsDone = new CompletableFuture<>();
                        WebRtcTransport.ChunkReassembler reassembler = new WebRtcTransport.ChunkReassembler();
                        rtc.setOnFrame(pkt -> {
                            byte[] whole = reassembler.push(pkt);
                            if (whole != null) onMeshBinary(whole, nextSess, this.routeId, this.sessionId, hsDone, null);
                        });
                        byte[] hsSalt = MeshCrypto.sha256((this.routeId + ":handshake").getBytes(StandardCharsets.UTF_8));
                        byte[] hsKey = MeshCrypto.hkdfSha256(sharedSecret, hsSalt, "redrelay-mesh-v1:handshake".getBytes(StandardCharsets.UTF_8), 32);
                        byte[] hsFrame = MeshCrypto.encryptFrame(
                                hsKey, this.routeId, MeshCrypto.DIR_C2N, this.epoch, 1L,
                                Json.stringify(Map.of("type", "mesh_handshake", "grant", grant, "signature", sig)).getBytes(StandardCharsets.UTF_8),
                                MeshCrypto.FLAG_HANDSHAKE, keyPair.publicKey, false);
                        nextSess.sendSeqNo = 1L;
                        rtc.sendFrame(hsFrame);
                        hsDone.get(TIER2_WEBRTC_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                        this.webrtc = rtc;
                        this.session = nextSess;
                        setTier("TIER2_WEBRTC_P2P", 2, "p2p_webrtc", System.currentTimeMillis() - t0);
                        return Map.of("mode", "p2p_webrtc", "tier", 2, "activeTransportTier", "TIER2_WEBRTC_P2P");
                    } catch (Exception ignored) {
                        if (rtc != null) try { rtc.close(); } catch (Exception ignored2) {}
                    }
                } else if ("regional_relay".equals(mode)) {
                    List<Map<String, Object>> pool = (List<Map<String, Object>>) t.get("candidates");
                    if (pool == null || pool.isEmpty()) {
                        pool = new ArrayList<>();
                        if (t.get("relay") instanceof Map) pool.add((Map<String, Object>) t.get("relay"));
                    }
                    for (Map<String, Object> cand : raceCandidateRelays(pool, TIER3_RTT_RACE_TIMEOUT_MS)) {
                        Map<String, Object> eps = (Map<String, Object>) cand.get("endpoints");
                        if (eps == null || eps.get("wss") == null) continue;
                        try {
                            openEncryptedSocket(String.valueOf(eps.get("wss")), this.routeId, String.valueOf(cand.get("relayId")), this.epoch, grant, sig, 2500);
                            setTier("TIER3_REGIONAL_RELAY", 3, String.valueOf(cand.get("relayId")), System.currentTimeMillis() - t0);
                            return Map.of("mode", "regional_relay", "tier", 3, "relayId", this.activeRelayId, "activeTransportTier", "TIER3_REGIONAL_RELAY");
                        } catch (Exception ignored) {}
                    }
                } else if ("strict_two_hop".equals(mode) && t.get("entryRelay") instanceof Map) {
                    Map<String, Object> entry = (Map<String, Object>) t.get("entryRelay");
                    Map<String, Object> eps = (Map<String, Object>) entry.get("endpoints");
                    String entryRoute = String.valueOf(t.get("entryRouteId"));
                    if (eps != null && eps.get("wss") != null) {
                        try {
                            openEncryptedSocket(String.valueOf(eps.get("wss")), entryRoute, String.valueOf(entry.get("relayId")), this.epoch, grant, sig, 2500);
                            setTier("TIER3_REGIONAL_RELAY", 3, String.valueOf(entry.get("relayId")), System.currentTimeMillis() - t0);
                            return Map.of("mode", "strict_two_hop", "tier", 3, "entryRelayId", this.activeRelayId, "activeTransportTier", "TIER3_REGIONAL_RELAY");
                        } catch (Exception ignored) {}
                    }
                }
            }
        }
        setTier("TIER4_HUB_WSS", 4, "hub", System.currentTimeMillis() - t0);
        return Map.of("mode", "hub_fallback", "tier", 4, "activeTransportTier", "TIER4_HUB_WSS");
    }

    private void setTier(String label, int tier, String relayId, long elapsedMs) {
        this.activeTransportTier = label;
        this.activeTier = tier;
        this.activeRelayId = relayId;
        if (!silent) System.out.println("[RedRelay] Transport: " + label + " (" + Math.max(0, elapsedMs) + "ms)");
    }

    private void openEncryptedSocket(String endpoint, String routeId, String relayId, int epoch,
                                     Map<String, Object> grant, String sig, int timeoutMs) throws Exception {
        byte[] sharedSecret = MeshCrypto.computeX25519SharedSecret(keyPair.privateKey, MeshCrypto.decodeRaw32(targetNodePubKey, "targetNodePubKey"));
        MeshCrypto.MeshSession nextSess = new MeshCrypto.MeshSession("client", routeId, String.valueOf(grant.get("sessionId")), sharedSecret, epoch);
        CompletableFuture<Void> hsDone = new CompletableFuture<>();
        ByteArrayOutputStream binaryAccum = new ByteArrayOutputStream();

        String sep = endpoint.contains("?") ? "&" : "?";
        WebSocket sock = http.newWebSocketBuilder()
                .connectTimeout(Duration.ofMillis(timeoutMs))
                .buildAsync(URI.create(endpoint + sep + "routeId=" + routeId + "&side=a"), new WebSocket.Listener() {
                    @Override
                    public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data, boolean last) {
                        byte[] chunk = new byte[data.remaining()];
                        data.get(chunk);
                        binaryAccum.write(chunk, 0, chunk.length);
                        if (last) {
                            byte[] frame = binaryAccum.toByteArray();
                            binaryAccum.reset();
                            onMeshBinary(frame, nextSess, routeId, String.valueOf(grant.get("sessionId")), hsDone, webSocket);
                        }
                        webSocket.request(1);
                        return null;
                    }
                    @Override
                    public void onError(WebSocket webSocket, Throwable error) {
                        if (!hsDone.isDone()) hsDone.completeExceptionally(error);
                    }
                }).get(timeoutMs, TimeUnit.MILLISECONDS);

        byte[] hsSalt = MeshCrypto.sha256((routeId + ":handshake").getBytes(StandardCharsets.UTF_8));
        byte[] hsKey = MeshCrypto.hkdfSha256(sharedSecret, hsSalt, "redrelay-mesh-v1:handshake".getBytes(StandardCharsets.UTF_8), 32);
        Map<String, Object> hsObj = Map.of("type", "mesh_handshake", "grant", grant, "signature", sig);
        byte[] hsFrame = MeshCrypto.encryptFrame(
                hsKey, routeId, MeshCrypto.DIR_C2N, epoch, 1L,
                Json.stringify(hsObj).getBytes(StandardCharsets.UTF_8), MeshCrypto.FLAG_HANDSHAKE, keyPair.publicKey, false);
        nextSess.sendSeqNo = 1L;
        sock.sendBinary(ByteBuffer.wrap(hsFrame), true);
        hsDone.get(timeoutMs, TimeUnit.MILLISECONDS);

        this.ws = sock;
        this.session = nextSess;
        this.routeId = routeId;
        this.epoch = epoch;
        this.activeRelayId = relayId;
    }

    @SuppressWarnings("unchecked")
    private void onMeshBinary(byte[] frame, MeshCrypto.MeshSession sess, String rId, String sid,
                              CompletableFuture<Void> hsDone, WebSocket sock) {
        try {
            MeshCrypto.FrameHeader hdr = MeshCrypto.parseFrameHeader(frame);
            Object parsed = sess.decryptJson(frame);
            if (!(parsed instanceof Map)) return;
            Map<String, Object> payload = (Map<String, Object>) parsed;
            if (!hsDone.isDone() && hdr.flags == MeshCrypto.FLAG_KEY_CONFIRM && "mesh_handshake_ack".equals(payload.get("type"))) {
                boolean okTag = MeshCrypto.verifyHandshakeConfirmTag(
                        String.valueOf(payload.get("confirmTag")), sess.confirmKey, rId, sid, keyPair.publicKeyHex, targetNodePubKey, "node");
                if (okTag) hsDone.complete(null);
                else hsDone.completeExceptionally(new RedRelayException("Handshake confirmTag mismatch", 403, "MITM_CONFIRM_TAG"));
                return;
            }
            Object id = payload.get("id");
            if (id != null) {
                CompletableFuture<Map<String, Object>> fut = pending.remove(String.valueOf(id));
                pendingPayloads.remove(String.valueOf(id));
                if (fut != null) {
                    if (Boolean.TRUE.equals(payload.get("ok"))) fut.complete(payload);
                    else fut.completeExceptionally(new RedRelayException(String.valueOf(payload.get("error")), 500, "MESH_CMD_ERROR"));
                }
            }
        } catch (Exception e) {
            if (!hsDone.isDone()) hsDone.completeExceptionally(e);
            if (sock != null) sock.abort();
        }
    }

    public boolean isActive() {
        boolean rtcOk = webrtc != null && webrtc.isOpen();
        boolean wsOk = ws != null && !ws.isOutputClosed();
        return (rtcOk || wsOk) && session != null && !session.closed;
    }

    public Map<String, Object> migrateTo(Map<String, Object> migrateFrame) throws Exception {
        long t0 = System.currentTimeMillis();
        migrating = true;
        WebSocket oldWs = this.ws;
        WebRtcTransport.PeerAdapter oldRtc = this.webrtc;
        MeshCrypto.MeshSession oldSess = this.session;

        try {
            Object tierObj = migrateFrame.get("tier");
            int targetTier = tierObj instanceof Number ? ((Number) tierObj).intValue() : 3;
            Object epObj = migrateFrame.get("relayEndpoint");
            if (targetTier == 4 || epObj == null || String.valueOf(epObj).isEmpty()) {
                this.ws = null;
                this.webrtc = null;
                this.session = null;
                setTier("TIER4_HUB_WSS", 4, "hub", System.currentTimeMillis() - t0);
                migrating = false;
                if (oldSess != null) oldSess.close();
                if (oldRtc != null) oldRtc.close();
                if (oldWs != null) oldWs.abort();
                return Map.of("tier", 4, "mode", "hub_fallback", "elapsedMs", System.currentTimeMillis() - t0);
            }

            String newRouteId = String.valueOf(migrateFrame.get("newRouteId") != null ? migrateFrame.get("newRouteId") : migrateFrame.get("routeId"));
            String newRelayId = String.valueOf(migrateFrame.get("relayId"));
            String newEndpoint = String.valueOf(epObj);
            int newEpoch = migrateFrame.get("epoch") instanceof Number ? ((Number) migrateFrame.get("epoch")).intValue() : (this.epoch + 1);
            @SuppressWarnings("unchecked")
            Map<String, Object> grant = (Map<String, Object>) migrateFrame.get("grant");
            String sig = String.valueOf(migrateFrame.get("signature"));

            MeshCrypto.GrantVerifyResult check = MeshCrypto.verifyRelaySessionGrant(
                    grant, sig, hubPublicKey, newRouteId, keyPair.publicKeyHex, targetNodePubKey, null);
            if (!check.ok) {
                migrating = false;
                throw new RedRelayException("Migration grant rejected: " + check.error, 403, check.code);
            }

            int deadline = migrateFrame.get("deadlineMs") instanceof Number ? Math.min(450, ((Number) migrateFrame.get("deadlineMs")).intValue()) : 450;
            openEncryptedSocket(newEndpoint, newRouteId, newRelayId, newEpoch, grant, sig, deadline);
            this.webrtc = null;
            setTier("TIER3_REGIONAL_RELAY", 3, newRelayId, System.currentTimeMillis() - t0);
            migrating = false;

            int replayed = 0;
            for (Map.Entry<String, Map<String, Object>> ent : pendingPayloads.entrySet()) {
                if (isActive() && session != null && pending.containsKey(ent.getKey())) {
                    byte[] frame = session.encryptJson(ent.getValue(), MeshCrypto.FLAG_DATA, null);
                    sendRawFrame(frame);
                    replayed++;
                }
            }
            if (oldSess != null) oldSess.close();
            if (oldRtc != null) oldRtc.close();
            if (oldWs != null && oldWs != this.ws) oldWs.abort();
            return Map.of("tier", 3, "relayId", newRelayId, "elapsedMs", System.currentTimeMillis() - t0, "replayed", replayed);
        } catch (Exception e) {
            migrating = false;
            throw e;
        }
    }

    private void sendRawFrame(byte[] frame) {
        if (webrtc != null && webrtc.isOpen()) {
            webrtc.sendFrame(frame);
        } else if (ws != null) {
            ws.sendBinary(ByteBuffer.wrap(frame), true);
        } else {
            throw new RedRelayException("No active mesh transport", 0, "NO_TRANSPORT");
        }
    }

    public CompletableFuture<Map<String, Object>> sendCommandAsync(List<?> cmd, int timeoutMs) {
        return sendPayloadAsync(Map.of("cmd", cmd, "db", db), timeoutMs);
    }

    public CompletableFuture<Map<String, Object>> sendPipelineAsync(List<? extends List<?>> commands, boolean atomic, int timeoutMs) {
        if (commands.size() > 500) throw new IllegalArgumentException("Mesh pipeline exceeds max 500 commands");
        return sendPayloadAsync(Map.of("pipeline", commands, "atomic", atomic, "db", db), timeoutMs);
    }

    private CompletableFuture<Map<String, Object>> sendPayloadAsync(Map<String, Object> body, int timeoutMs) {
        String id = UUID.randomUUID().toString();
        Map<String, Object> wire = new LinkedHashMap<>(body);
        wire.put("id", id);
        wire.put("correlationId", "cid_" + id.substring(0, 12));
        CompletableFuture<Map<String, Object>> fut = new CompletableFuture<>();
        pending.put(id, fut);
        pendingPayloads.put(id, wire);
        if (isActive() && !migrating) {
            byte[] frame = session.encryptJson(wire, MeshCrypto.FLAG_DATA, null);
            sendRawFrame(frame);
        }
        scheduler.schedule(() -> {
            CompletableFuture<Map<String, Object>> p = pending.remove(id);
            pendingPayloads.remove(id);
            if (p != null && !p.isDone()) p.completeExceptionally(new RedRelayException("Mesh request timeout", 504, "TIMEOUT"));
        }, timeoutMs, TimeUnit.MILLISECONDS);
        return fut;
    }

    @Override
    public void close() {
        closed = true;
        for (CompletableFuture<Map<String, Object>> fut : pending.values()) {
            fut.completeExceptionally(new RedRelayException("MeshClient closed", 0, "CLOSED"));
        }
        pending.clear();
        pendingPayloads.clear();
        if (session != null) { session.close(); session = null; }
        if (webrtc != null) { webrtc.close(); webrtc = null; }
        if (ws != null) { ws.abort(); ws = null; }
        scheduler.shutdownNow();
    }
}
