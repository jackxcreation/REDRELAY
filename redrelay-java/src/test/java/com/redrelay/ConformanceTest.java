package com.redrelay;

import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Conformance and transport test suite for redrelay-java against docs/conformance/rrm1-vectors.json.
 */
public final class ConformanceTest {
    private static int passed = 0;

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
        passed++;
    }

    private static void checkEq(Object actual, Object expected, String msg) {
        if (!String.valueOf(expected).equals(String.valueOf(actual))) {
            throw new AssertionError("FAIL: " + msg + " | expected=" + expected + " actual=" + actual);
        }
        passed++;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> loadVectors() throws Exception {
        Path p1 = Path.of("docs/conformance/rrm1-vectors.json");
        Path p2 = Path.of("../docs/conformance/rrm1-vectors.json");
        Path chosen = Files.exists(p1) ? p1 : p2;
        if (!Files.exists(chosen)) {
            throw new IllegalStateException("Cannot locate docs/conformance/rrm1-vectors.json");
        }
        String raw = Files.readString(chosen, StandardCharsets.UTF_8);
        return (Map<String, Object>) Json.parse(raw);
    }

    @SuppressWarnings("unchecked")
    public static void main(String[] args) throws Exception {
        Map<String, Object> vec = loadVectors();

        // 1. X25519 + HKDF-SHA256 + Key Confirmation + Zero-Point Rejection
        Map<String, Object> xk = (Map<String, Object>) vec.get("x25519Hkdf");
        byte[] cPriv = MeshCrypto.hexToBytes((String) xk.get("clientPrivHex"));
        byte[] cPub = MeshCrypto.x25519PublicFromPrivate(cPriv);
        checkEq(MeshCrypto.bytesToHex(cPub), xk.get("clientPubHex"), "client X25519 pubkey");
        byte[] nPriv = MeshCrypto.hexToBytes((String) xk.get("nodePrivHex"));
        byte[] nPub = MeshCrypto.x25519PublicFromPrivate(nPriv);
        checkEq(MeshCrypto.bytesToHex(nPub), xk.get("nodePubHex"), "node X25519 pubkey");

        byte[] shared = MeshCrypto.computeX25519SharedSecret(cPriv, nPub);
        checkEq(MeshCrypto.bytesToHex(shared), xk.get("sharedSecretHex"), "X25519 shared secret");
        MeshCrypto.SessionKeys sk = MeshCrypto.deriveSessionKeys(shared, (String) xk.get("routeId"), (String) xk.get("sessionId"));
        checkEq(MeshCrypto.bytesToHex(sk.c2nKey), xk.get("c2nKeyHex"), "HKDF c2n key");
        checkEq(MeshCrypto.bytesToHex(sk.n2cKey), xk.get("n2cKeyHex"), "HKDF n2c key");
        checkEq(MeshCrypto.bytesToHex(sk.confirmKey), xk.get("confirmKeyHex"), "HKDF confirm key");

        String cTag = MeshCrypto.computeHandshakeConfirmTag(
                sk.confirmKey, (String) xk.get("routeId"), (String) xk.get("sessionId"),
                (String) xk.get("clientPubHex"), (String) xk.get("nodePubHex"), "client");
        String nTag = MeshCrypto.computeHandshakeConfirmTag(
                sk.confirmKey, (String) xk.get("routeId"), (String) xk.get("sessionId"),
                (String) xk.get("clientPubHex"), (String) xk.get("nodePubHex"), "node");
        checkEq(cTag, xk.get("clientConfirmTagHex"), "client confirmTag");
        checkEq(nTag, xk.get("nodeReadyTagHex"), "node ready confirmTag");

        boolean zeroRejected = false;
        try {
            MeshCrypto.computeX25519SharedSecret(cPriv, MeshCrypto.hexToBytes((String) xk.get("lowOrderZeroPubHex")));
        } catch (IllegalArgumentException e) {
            zeroRejected = true;
        }
        check(zeroRejected, "RFC 7748 all-zero shared secret rejected");

        // 2. Ed25519 RelaySessionGrant & WebRTC Signal Envelope
        Map<String, Object> eg = (Map<String, Object>) vec.get("ed25519Grant");
        Map<String, Object> grant = (Map<String, Object>) eg.get("grant");
        String canonical = MeshCrypto.canonicalJson(grant);
        checkEq(canonical, eg.get("grantCanonical"), "canonical grant JSON");
        long nowSec = ((Number) eg.get("nowSec")).longValue();
        MeshCrypto.GrantVerifyResult grHex = MeshCrypto.verifyRelaySessionGrant(
                grant, (String) eg.get("grantSignatureB64u"), (String) eg.get("hubPubHex"),
                (String) grant.get("routeId"), (String) grant.get("clientEphemeralPubKey"),
                (String) grant.get("targetNodePubKey"), nowSec);
        check(grHex.ok, "grant verifies with hex pubkey: " + grHex.error);
        MeshCrypto.GrantVerifyResult grPem = MeshCrypto.verifyRelaySessionGrant(
                grant, (String) eg.get("grantSignatureB64u"), (String) eg.get("hubPubPem"),
                (String) grant.get("routeId"), (String) grant.get("clientEphemeralPubKey"),
                (String) grant.get("targetNodePubKey"), nowSec);
        check(grPem.ok, "grant verifies with PEM pubkey: " + grPem.error);

        MeshCrypto.GrantVerifyResult grSwap = MeshCrypto.verifyRelaySessionGrant(
                grant, (String) eg.get("grantSignatureB64u"), (String) eg.get("hubPubHex"),
                (String) grant.get("routeId"), "ff".repeat(32), (String) grant.get("targetNodePubKey"), nowSec);
        check(!grSwap.ok && "MITM_CLIENT_KEY_SWAP".equals(grSwap.code), "MITM client key swap blocked");

        Map<String, Object> wsVec = (Map<String, Object>) vec.get("webrtcSignalEnvelope");
        Map<?, ?> wsEnv = (Map<?, ?>) wsVec.get("envelope");
        String wsSdp = (String) wsVec.get("sdp");
        String wsExpFp = (String) wsVec.get("expectedFingerprint");
        long wsNowSec = ((Number) wsVec.get("nowSec")).longValue();
        MeshCrypto.GrantVerifyResult wrOk = MeshCrypto.verifyWebRtcSignalEnvelope(
                wsEnv, (String) wsVec.get("signatureB64u"),
                (String) eg.get("hubPubHex"), String.valueOf(wsEnv.get("sessionId")),
                wsSdp, wsExpFp, wsNowSec);
        check(wrOk.ok, "WebRTC signal envelope verifies: " + wrOk.error);
        checkEq(MeshCrypto.extractDtlsFingerprintFromSdp(wsSdp), wsExpFp, "extract DTLS fingerprint");
        MeshCrypto.GrantVerifyResult wrTamper = MeshCrypto.verifyWebRtcSignalEnvelope(
                wsEnv, (String) wsVec.get("signatureB64u"),
                (String) eg.get("hubPubHex"), String.valueOf(wsEnv.get("sessionId")),
                wsSdp, "00:".repeat(31) + "00", wsNowSec);
        check(!wrTamper.ok, "DTLS fingerprint mismatch rejected");

        // 3. AES-256-GCM RRM1 Frames + Padding + Anti-Replay
        Map<String, Object> af = (Map<String, Object>) vec.get("aesGcmFrame");
        byte[] c2nKey = MeshCrypto.hexToBytes((String) af.get("c2nKeyHex"));
        String rId = (String) af.get("routeId");
        int epoch = ((Number) af.get("epoch")).intValue();
        long seqNo = ((Number) af.get("seqNo")).longValue();
        byte[] pt = ((String) af.get("plaintextUtf8")).getBytes(StandardCharsets.UTF_8);
        byte[] frame = MeshCrypto.encryptFrame(c2nKey, rId, MeshCrypto.DIR_C2N, epoch, seqNo, pt, MeshCrypto.FLAG_DATA, null, true);
        checkEq(MeshCrypto.bytesToHex(frame), af.get("frameHex"), "AES-256-GCM RRM1 frame exact match");

        byte[] decPt = MeshCrypto.decryptFrame(c2nKey, frame, rId, MeshCrypto.DIR_C2N, epoch, 0L);
        checkEq(new String(decPt, StandardCharsets.UTF_8), af.get("plaintextUtf8"), "AES-256-GCM decrypt");

        byte[] tampered = Arrays.copyOf(frame, frame.length);
        tampered[tampered.length - 1] ^= 0x01;
        boolean gcmFailed = false;
        try {
            MeshCrypto.decryptFrame(c2nKey, tampered, rId, MeshCrypto.DIR_C2N, epoch, 0L);
        } catch (RedRelayException e) {
            gcmFailed = "GCM_AUTH_FAIL".equals(e.getCode());
        }
        check(gcmFailed, "tampered frame rejected with GCM_AUTH_FAIL");

        boolean replayRejected = false;
        try {
            MeshCrypto.decryptFrame(c2nKey, frame, rId, MeshCrypto.DIR_C2N, epoch, seqNo);
        } catch (RedRelayException e) {
            replayRejected = "REPLAY_DETECTED".equals(e.getCode());
        }
        check(replayRejected, "replayed frame rejected with REPLAY_DETECTED");

        Map<String, Object> hsVec = (Map<String, Object>) af.get("handshake");
        byte[] hsFrame = MeshCrypto.encryptFrame(
                MeshCrypto.hexToBytes((String) hsVec.get("handshakeKeyHex")),
                rId, MeshCrypto.DIR_C2N, epoch, 1L,
                ((String) hsVec.get("plaintextUtf8")).getBytes(StandardCharsets.UTF_8),
                MeshCrypto.FLAG_HANDSHAKE,
                MeshCrypto.hexToBytes((String) hsVec.get("clientEphemeralPubHex")),
                true);
        checkEq(MeshCrypto.bytesToHex(hsFrame), hsVec.get("frameHex"), "handshake RRM1 frame exact match");

        List<Map<String, Object>> bucketCases = (List<Map<String, Object>>) af.get("bucketCases");
        for (Map<String, Object> bc : bucketCases) {
            int rawLen = ((Number) bc.get("rawPayloadLen")).intValue();
            int expBucket = ((Number) bc.get("paddedBucketBytes")).intValue();
            checkEq(MeshCrypto.selectPaddingBucket(4 + rawLen), expBucket, "bucket size for " + rawLen);
        }

        // 4. WebRTC 14 KB Chunking & Reassembly
        Map<String, Object> wc = (Map<String, Object>) vec.get("webrtcChunking");
        byte[] smallRaw = MeshCrypto.hexToBytes((String) wc.get("smallRawHex"));
        List<byte[]> smallPkts = WebRtcTransport.encodeChunkedFrames(smallRaw, null);
        List<String> expSmall = (List<String>) wc.get("smallPacketsHex");
        checkEq(smallPkts.size(), expSmall.size(), "small chunk count");
        checkEq(MeshCrypto.bytesToHex(smallPkts.get(0)), expSmall.get(0), "small chunk packet");

        int largeLen = ((Number) wc.get("largeRawLen")).intValue();
        List<String> expLarge = (List<String>) wc.get("largePacketsHex");
        WebRtcTransport.ChunkReassembler reassembler = new WebRtcTransport.ChunkReassembler();
        // Push out-of-order (2, 0, 1) to verify reassembly + ordering
        check(reassembler.push(MeshCrypto.hexToBytes(expLarge.get(2))) == null, "partial chunk 2 returns null");
        check(reassembler.push(MeshCrypto.hexToBytes(expLarge.get(0))) == null, "partial chunk 0 returns null");
        byte[] largeRaw = reassembler.push(MeshCrypto.hexToBytes(expLarge.get(1)));
        check(largeRaw != null && largeRaw.length == largeLen, "large WebRTC chunk reassembly length");
        checkEq(MeshCrypto.bytesToHex(MessageDigest.getInstance("SHA-256").digest(largeRaw)), wc.get("largeRawSha256Hex"), "large payload sha256");
        List<byte[]> largePkts = WebRtcTransport.encodeChunkedFrames(largeRaw, ((Number) wc.get("largeMsgId")).intValue());
        checkEq(largePkts.size(), expLarge.size(), "large chunk count");
        for (int i = 0; i < largePkts.size(); i++) {
            checkEq(MeshCrypto.bytesToHex(largePkts.get(i)), expLarge.get(i), "large chunk[" + i + "]");
        }

        // 5. Happy Eyeballs & RTT Candidate Race
        ScheduledExecutorService exec = Executors.newScheduledThreadPool(2);
        try {
            String winner = MeshClient.happyEyeballsRace(
                    () -> {
                        CompletableFuture<String> f = new CompletableFuture<>();
                        f.completeExceptionally(new RuntimeException("no ipv6"));
                        return f;
                    },
                    () -> CompletableFuture.completedFuture("ipv4-ok"),
                    150, 1000, exec).get();
            checkEq(winner, "ipv4-ok", "Happy Eyeballs IPv4 fallback");

            MeshClient mc = new MeshClient("https://hub.example", "tok", "n1", 0, "auto", "", "", "", null, true);
            mc.setProbeRelayFn((cand, tms) -> {
                String id = String.valueOf(cand.get("relayId"));
                return CompletableFuture.completedFuture("r1".equals(id) ? 140L : ("r2".equals(id) ? 18L : 95L));
            });
            List<Map<String, Object>> ranked = mc.raceCandidateRelays(List.of(
                    Map.of("relayId", "r1", "endpoints", Map.of("wss", "wss://r1.example/relay")),
                    Map.of("relayId", "r2", "endpoints", Map.of("wss", "wss://r2.example/relay")),
                    Map.of("relayId", "r3", "endpoints", Map.of("wss", "wss://r3.example/relay"))
            ), 300);
            checkEq(ranked.get(0).get("relayId"), "r2", "RTT race selects lowest RTT");
            mc.close();
        } finally {
            exec.shutdownNow();
        }

        // 6. 429 Token Rate-Limit Retry vs Backpressure Non-Retry & Full Command Helpers
        AtomicInteger hits = new AtomicInteger();
        HttpServer srv = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        srv.createContext("/db/0", ex -> {
            byte[] reqBytes = ex.getRequestBody().readAllBytes();
            String reqStr = new String(reqBytes, StandardCharsets.UTF_8);
            int n = hits.incrementAndGet();
            String body;
            int status = 200;
            if (reqStr.contains("RATE_TEST") && n == 1) {
                status = 429;
                body = "{\"ok\":false,\"error\":\"Token rate limit exceeded\",\"code\":\"RATE_LIMIT\"}";
            } else if (reqStr.contains("BACKPRESSURE_TEST")) {
                status = 429;
                body = "{\"ok\":false,\"error\":\"Node backpressure queue full\",\"code\":\"BACKPRESSURE\"}";
            } else if (reqStr.contains("DBSIZE")) {
                body = "{\"ok\":true,\"result\":42}";
            } else if (reqStr.contains("KEYS")) {
                body = "{\"ok\":true,\"result\":[\"k1\",\"k2\"]}";
            } else {
                body = "{\"ok\":true,\"result\":\"OK\"}";
            }
            byte[] out = body.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(status, out.length);
            try (OutputStream os = ex.getResponseBody()) { os.write(out); }
        });
        srv.start();
        int port = srv.getAddress().getPort();
        try (RedRelay rr = new RedRelay(
                "redrelay://tok1234567890@127.0.0.1:" + port + "/0?insecure=1",
                new RedRelay.Options().rateLimitBaseMs(50).rateLimitMaxMs(100))) {
            checkEq(rr.activeTransportTier(), "TIER4_HUB_HTTPS", "default transport tier");
            checkEq(rr.cmd("RATE_TEST"), "OK", "429 token rate limit retried");
            checkEq(hits.get(), 2, "429 token rate limit sent 2 attempts");

            hits.set(0);
            boolean bpThrew = false;
            try {
                rr.cmd("BACKPRESSURE_TEST");
            } catch (RedRelayException e) {
                bpThrew = e.getStatus() == 429;
            }
            check(bpThrew && hits.get() == 1, "backpressure 429 never retried");
            checkEq(rr.dbsize(), 42L, "dbsize helper");
            checkEq(rr.keys("k*").size(), 2, "keys helper");
            checkEq(rr.setAsync("ak", "av", new RedRelay.SetOptions().ex(10).nx()).get(), "OK", "async set with options");
        } finally {
            srv.stop(0);
        }

        System.out.println("redrelay-java ConformanceTest: ALL " + passed + " CHECKS PASSED");
    }
}
