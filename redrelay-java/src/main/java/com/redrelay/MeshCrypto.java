package com.redrelay;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * RedRelay Zero-Trust Mesh Cryptography Module (RRM1) for Java 17+.
 * Uses standard JCE (SunEC X25519 + Ed25519 + SunJCE AES/GCM/NoPadding + HmacSHA256)
 * so byte-for-byte wire compatibility with rrm1-vectors.json requires zero external JARs.
 */
public final class MeshCrypto {
    private MeshCrypto() {}

    public static final byte[] MAGIC = new byte[]{'R', 'R', 'M', '1'};
    public static final byte VERSION = 0x01;

    public static final byte FLAG_DATA = 0x01;
    public static final byte FLAG_HANDSHAKE = 0x02;
    public static final byte FLAG_KEY_CONFIRM = 0x03;
    public static final byte FLAG_CLOSE = 0x04;

    public static final byte DIR_C2N = 0x01;
    public static final byte DIR_N2C = 0x02;

    public static final int HEADER_BYTES = 50;
    public static final int X25519_KEY_BYTES = 32;
    public static final int ROUTE_ID_BYTES = 16;
    public static final int TAG_BYTES = 16;
    public static final int NONCE_BYTES = 12;

    public static final int[] PADDING_BUCKETS = new int[]{256, 1024, 4096, 16384};
    public static final int LARGE_FRAME_STEP = 4096;
    public static final int MAX_FRAME_PLAINTEXT_BYTES = 2 * 1024 * 1024;
    public static final int MAX_WIRE_FRAME_BYTES = HEADER_BYTES + X25519_KEY_BYTES + MAX_FRAME_PLAINTEXT_BYTES + LARGE_FRAME_STEP;

    public static final String GRANT_DOMAIN_PREFIX = "REDRELAY-MESH-GRANT-V1\n";
    public static final String WEBRTC_SIGNAL_DOMAIN_PREFIX = "REDRELAY-WEBRTC-SIGNAL-V1\n";
    public static final int WEBRTC_SIGNAL_TTL_SEC = 15;
    public static final String DEFAULT_GRANT_ISSUER = "redrelay-hub";
    public static final String DEFAULT_GRANT_AUDIENCE = "redrelay-mesh";
    public static final int MAX_GRANT_TTL_SEC = 30;

    private static final byte[] X25519_SPKI_PREFIX = hexToBytes("302a300506032b656e032100");
    private static final byte[] X25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b656e04220420");
    private static final byte[] ED25519_SPKI_PREFIX = hexToBytes("302a300506032b6570032100");
    private static final byte[] ED25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b657004220420");
    private static final byte[] ZERO_32 = new byte[32];
    private static final SecureRandom RNG = new SecureRandom();
    private static final Pattern HEX32_RE = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern ROUTE_ID_RE = Pattern.compile("^[0-9a-f]{32}$");
    private static final Pattern SDP_FP_RE = Pattern.compile("^a=fingerprint:sha-256\\s+([0-9a-fA-F:]{95})\\s*$", Pattern.MULTILINE);

    public static final class X25519KeyPair {
        public final byte[] publicKey;
        public final byte[] privateKey;
        public final String publicKeyHex;
        public final String privateKeyHex;

        public X25519KeyPair(byte[] privateKey, byte[] publicKey) {
            this.privateKey = Arrays.copyOf(privateKey, 32);
            this.publicKey = Arrays.copyOf(publicKey, 32);
            this.privateKeyHex = bytesToHex(this.privateKey);
            this.publicKeyHex = bytesToHex(this.publicKey);
        }
    }

    public static final class SessionKeys {
        public final String routeId;
        public final String sessionId;
        public final byte[] salt;
        public final byte[] c2nKey;
        public final byte[] n2cKey;
        public final byte[] confirmKey;

        public SessionKeys(String routeId, String sessionId, byte[] salt, byte[] c2nKey, byte[] n2cKey, byte[] confirmKey) {
            this.routeId = routeId;
            this.sessionId = sessionId;
            this.salt = salt;
            this.c2nKey = c2nKey;
            this.n2cKey = n2cKey;
            this.confirmKey = confirmKey;
        }
    }

    public static final class FrameHeader {
        public final byte version;
        public final byte flags;
        public final String routeId;
        public final byte dirByte;
        public final String direction;
        public final int epoch;
        public final long seqNo;
        public final byte[] tag;
        public final String clientEphemeralPubKey;
        public final byte[] ciphertext;

        public FrameHeader(byte version, byte flags, String routeId, byte dirByte, int epoch, long seqNo,
                           byte[] tag, String clientEphemeralPubKey, byte[] ciphertext) {
            this.version = version;
            this.flags = flags;
            this.routeId = routeId;
            this.dirByte = dirByte;
            this.direction = dirByte == DIR_C2N ? "c2n" : "n2c";
            this.epoch = epoch;
            this.seqNo = seqNo;
            this.tag = tag;
            this.clientEphemeralPubKey = clientEphemeralPubKey;
            this.ciphertext = ciphertext;
        }
    }

    public static final class GrantVerifyResult {
        public final boolean ok;
        public final String code;
        public final String error;

        public GrantVerifyResult(boolean ok, String code, String error) {
            this.ok = ok;
            this.code = code;
            this.error = error;
        }
    }

    public static byte[] hexToBytes(String hex) {
        String clean = hex == null ? "" : hex.trim();
        if ((clean.length() & 1) != 0) throw new IllegalArgumentException("Invalid hex length");
        byte[] out = new byte[clean.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(clean.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    public static String bytesToHex(byte[] bytes) {
        char[] hex = new char[bytes.length * 2];
        final char[] digits = "0123456789abcdef".toCharArray();
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            hex[i * 2] = digits[v >>> 4];
            hex[i * 2 + 1] = digits[v & 0x0F];
        }
        return new String(hex);
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    public static byte[] decodeRaw32(String input, String label) {
        if (input == null) throw new IllegalArgumentException(label + " is null");
        String s = input.trim();
        if (HEX32_RE.matcher(s).matches()) return hexToBytes(s);
        try {
            byte[] b = Base64.getUrlDecoder().decode(s);
            if (b.length == 32) return b;
        } catch (IllegalArgumentException ignored) {}
        try {
            byte[] b = Base64.getDecoder().decode(s);
            if (b.length == 32) return b;
        } catch (IllegalArgumentException ignored) {}
        throw new IllegalArgumentException(label + " must be 32-byte key (hex or base64url)");
    }

    public static byte[] normalizeRouteId(String routeId) {
        String s = routeId == null ? "" : routeId.trim().toLowerCase(Locale.ROOT);
        if (!ROUTE_ID_RE.matcher(s).matches()) {
            throw new IllegalArgumentException("routeId must be 32 lowercase hex chars");
        }
        return hexToBytes(s);
    }

    public static X25519KeyPair generateX25519KeyPair() {
        try {
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("X25519");
            KeyPair kp = kpg.generateKeyPair();
            byte[] spki = kp.getPublic().getEncoded();
            byte[] pkcs8 = kp.getPrivate().getEncoded();
            byte[] rawPub = Arrays.copyOfRange(spki, spki.length - 32, spki.length);
            byte[] rawPriv = Arrays.copyOfRange(pkcs8, pkcs8.length - 32, pkcs8.length);
            return new X25519KeyPair(rawPriv, rawPub);
        } catch (Exception e) {
            throw new IllegalStateException("X25519 keypair generation failed", e);
        }
    }

    public static byte[] x25519PublicFromPrivate(byte[] rawPriv) {
        if (rawPriv.length != 32) throw new IllegalArgumentException("rawPriv must be 32 bytes");
        // Derive public key by X25519 with Curve25519 basepoint u=9
        byte[] basePoint = new byte[32];
        basePoint[0] = 9;
        return rawX25519Agree(rawPriv, basePoint, false);
    }

    private static byte[] rawX25519Agree(byte[] rawPriv, byte[] rawPeerPub, boolean rejectZero) {
        try {
            KeyFactory kf = KeyFactory.getInstance("X25519");
            PrivateKey priv = kf.generatePrivate(new PKCS8EncodedKeySpec(concat(X25519_PKCS8_PREFIX, rawPriv)));
            PublicKey pub = kf.generatePublic(new X509EncodedKeySpec(concat(X25519_SPKI_PREFIX, rawPeerPub)));
            KeyAgreement ka = KeyAgreement.getInstance("X25519");
            ka.init(priv);
            ka.doPhase(pub, true);
            byte[] secret = ka.generateSecret();
            if (secret.length != 32 || (rejectZero && MessageDigest.isEqual(secret, ZERO_32))) {
                throw new IllegalArgumentException("Invalid X25519 shared secret (all-zero low-order point rejected)");
            }
            return secret;
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException("X25519 key agreement failed (all-zero or invalid point)", e);
        }
    }

    public static byte[] computeX25519SharedSecret(byte[] rawPriv, byte[] rawPeerPub) {
        if (rawPriv.length != 32 || rawPeerPub.length != 32) {
            throw new IllegalArgumentException("X25519 keys must be 32 bytes");
        }
        return rawX25519Agree(rawPriv, rawPeerPub, true);
    }

    public static byte[] sha256(byte[] input) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(input);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    public static byte[] hmacSha256(byte[] key, byte[] msg) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(msg);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    public static byte[] hkdfSha256(byte[] ikm, byte[] salt, byte[] info, int len) {
        byte[] effectiveSalt = (salt != null && salt.length > 0) ? salt : ZERO_32;
        byte[] prk = hmacSha256(effectiveSalt, ikm);
        byte[] out = new byte[len];
        byte[] t = new byte[0];
        int offset = 0;
        byte counter = 1;
        while (offset < len) {
            byte[] input = new byte[t.length + info.length + 1];
            System.arraycopy(t, 0, input, 0, t.length);
            System.arraycopy(info, 0, input, t.length, info.length);
            input[input.length - 1] = counter++;
            t = hmacSha256(prk, input);
            int take = Math.min(t.length, len - offset);
            System.arraycopy(t, 0, out, offset, take);
            offset += take;
        }
        return out;
    }

    public static SessionKeys deriveSessionKeys(byte[] sharedSecret, String routeId, String sessionId) {
        if (sharedSecret == null || sharedSecret.length != 32 || MessageDigest.isEqual(sharedSecret, ZERO_32)) {
            throw new IllegalArgumentException("All-zero or invalid shared secret rejected");
        }
        String routeHex = bytesToHex(normalizeRouteId(routeId));
        String sid = sessionId == null ? "" : sessionId.trim();
        if (sid.isEmpty()) throw new IllegalArgumentException("sessionId is required");
        byte[] salt = sha256((routeHex + ":" + sid).getBytes(StandardCharsets.UTF_8));
        byte[] c2n = hkdfSha256(sharedSecret, salt, "redrelay-mesh-v1:client->node".getBytes(StandardCharsets.UTF_8), 32);
        byte[] n2c = hkdfSha256(sharedSecret, salt, "redrelay-mesh-v1:node->client".getBytes(StandardCharsets.UTF_8), 32);
        byte[] confirm = hkdfSha256(sharedSecret, salt, "redrelay-mesh-v1:key-confirm".getBytes(StandardCharsets.UTF_8), 32);
        return new SessionKeys(routeHex, sid, salt, c2n, n2c, confirm);
    }

    public static String computeHandshakeConfirmTag(
            byte[] confirmKey, String routeId, String sessionId,
            String clientPubKey, String targetNodePubKey, String role) {
        String routeHex = bytesToHex(normalizeRouteId(routeId));
        String cHex = bytesToHex(decodeRaw32(clientPubKey, "clientEphemeralPubKey"));
        String nHex = bytesToHex(decodeRaw32(targetNodePubKey, "targetNodePubKey"));
        String label = "client".equals(role) ? "client-confirm" : "node-ready";
        String msg = label + ":" + routeHex + ":" + sessionId + ":" + cHex + ":" + nHex;
        return bytesToHex(hmacSha256(confirmKey, msg.getBytes(StandardCharsets.UTF_8)));
    }

    public static boolean verifyHandshakeConfirmTag(
            String expectedHex, byte[] confirmKey, String routeId, String sessionId,
            String clientPubKey, String targetNodePubKey, String role) {
        if (expectedHex == null || !HEX32_RE.matcher(expectedHex.trim()).matches()) return false;
        String actual = computeHandshakeConfirmTag(confirmKey, routeId, sessionId, clientPubKey, targetNodePubKey, role);
        return MessageDigest.isEqual(
                actual.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8),
                expectedHex.trim().toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8));
    }

    public static Object canonicalizeValue(Object val) {
        if (val == null) return null;
        if (val instanceof List<?>) {
            List<?> src = (List<?>) val;
            List<Object> out = new ArrayList<>(src.size());
            for (Object item : src) out.add(canonicalizeValue(item));
            return out;
        }
        if (val instanceof Map<?, ?>) {
            Map<?, ?> src = (Map<?, ?>) val;
            TreeMap<String, Object> sorted = new TreeMap<>();
            for (Map.Entry<?, ?> e : src.entrySet()) {
                if (e.getValue() != null) sorted.put(String.valueOf(e.getKey()), canonicalizeValue(e.getValue()));
            }
            return new LinkedHashMap<>(sorted);
        }
        return val;
    }

    public static String canonicalJson(Object obj) {
        return Json.stringify(canonicalizeValue(obj));
    }

    public static PublicKey loadEd25519PublicKey(String keyInput) {
        if (keyInput == null || keyInput.trim().isEmpty()) return null;
        try {
            String s = keyInput.trim();
            byte[] raw32;
            if (HEX32_RE.matcher(s).matches()) {
                raw32 = hexToBytes(s);
                return KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(concat(ED25519_SPKI_PREFIX, raw32)));
            }
            if (s.contains("-----BEGIN")) {
                String normalized = s.replace("\\n", "\n")
                        .replaceAll("-----BEGIN PUBLIC KEY-----", "")
                        .replaceAll("-----END PUBLIC KEY-----", "")
                        .replaceAll("\\s+", "");
                byte[] der = Base64.getDecoder().decode(normalized);
                return KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(der));
            }
        } catch (Exception ignored) {}
        return null;
    }

    public static String signEd25519WithSeed(byte[] seed32, byte[] message) {
        try {
            PrivateKey priv = KeyFactory.getInstance("Ed25519")
                    .generatePrivate(new PKCS8EncodedKeySpec(concat(ED25519_PKCS8_PREFIX, seed32)));
            Signature sig = Signature.getInstance("Ed25519");
            sig.initSign(priv);
            sig.update(message);
            return Base64.getUrlEncoder().withoutPadding().encodeToString(sig.sign());
        } catch (Exception e) {
            throw new IllegalStateException("Ed25519 signing failed", e);
        }
    }

    public static boolean verifyEd25519Signature(PublicKey pubKey, byte[] message, String sigB64u) {
        if (pubKey == null || sigB64u == null || !sigB64u.matches("^[A-Za-z0-9_-]+$")) return false;
        try {
            byte[] sigBytes = Base64.getUrlDecoder().decode(sigB64u);
            if (sigBytes.length != 64) return false;
            Signature sig = Signature.getInstance("Ed25519");
            sig.initVerify(pubKey);
            sig.update(message);
            return sig.verify(sigBytes);
        } catch (Exception e) {
            return false;
        }
    }

    public static GrantVerifyResult verifyRelaySessionGrant(
            Map<?, ?> grant, String sigB64u, String hubPublicKey,
            String expectedRouteId, String expectedClientPubKey, String expectedNodePubKey,
            Long nowSecOverride) {
        if (grant == null) return new GrantVerifyResult(false, "GRANT_INVALID", "Grant missing");
        PublicKey pub = loadEd25519PublicKey(hubPublicKey);
        if (pub == null) return new GrantVerifyResult(false, "NO_HUB_KEY", "Invalid Ed25519 Hub public key");
        byte[] signingInput = (GRANT_DOMAIN_PREFIX + canonicalJson(grant)).getBytes(StandardCharsets.UTF_8);
        if (!verifyEd25519Signature(pub, signingInput, sigB64u)) {
            return new GrantVerifyResult(false, "MITM_BAD_SIGNATURE", "RelaySessionGrant Ed25519 signature invalid");
        }
        if (!DEFAULT_GRANT_ISSUER.equals(String.valueOf(grant.get("iss")))) {
            return new GrantVerifyResult(false, "BAD_ISSUER", "Invalid issuer");
        }
        if (!DEFAULT_GRANT_AUDIENCE.equals(String.valueOf(grant.get("aud")))) {
            return new GrantVerifyResult(false, "BAD_AUDIENCE", "Invalid audience");
        }
        long nowSec = nowSecOverride != null ? nowSecOverride : Instant.now().getEpochSecond();
        Object iatObj = grant.get("iat");
        Object expObj = grant.get("exp");
        if (!(iatObj instanceof Number) || !(expObj instanceof Number)) {
            return new GrantVerifyResult(false, "BAD_TIMESTAMPS", "Missing timestamps");
        }
        long iat = ((Number) iatObj).longValue();
        long exp = ((Number) expObj).longValue();
        if (nowSec >= exp + 5) return new GrantVerifyResult(false, "GRANT_EXPIRED", "Grant expired");
        if (iat > nowSec + 5) return new GrantVerifyResult(false, "GRANT_NOT_YET_VALID", "Grant not yet valid");
        if (exp - iat > MAX_GRANT_TTL_SEC + 5) return new GrantVerifyResult(false, "GRANT_TTL_TOO_LONG", "Grant TTL too long");
        if (expectedRouteId != null && !expectedRouteId.equalsIgnoreCase(String.valueOf(grant.get("routeId")))) {
            return new GrantVerifyResult(false, "MITM_ROUTE_MISMATCH", "RouteId mismatch");
        }
        if (expectedClientPubKey != null) {
            String expC = bytesToHex(decodeRaw32(expectedClientPubKey, "expectedClientPubKey"));
            if (!expC.equalsIgnoreCase(String.valueOf(grant.get("clientEphemeralPubKey")))) {
                return new GrantVerifyResult(false, "MITM_CLIENT_KEY_SWAP", "Client pubkey mismatch (MITM blocked)");
            }
        }
        if (expectedNodePubKey != null) {
            String expN = bytesToHex(decodeRaw32(expectedNodePubKey, "expectedNodePubKey"));
            if (!expN.equalsIgnoreCase(String.valueOf(grant.get("targetNodePubKey")))) {
                return new GrantVerifyResult(false, "MITM_NODE_KEY_SWAP", "Node pubkey mismatch (MITM blocked)");
            }
        }
        return new GrantVerifyResult(true, "OK", "");
    }

    public static String normalizeDtlsFingerprint(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "";
        String clean = raw.trim().replaceFirst("(?i)^sha-256\\s+", "").toLowerCase(Locale.ROOT);
        if (!clean.matches("^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$")) return "";
        return clean;
    }

    public static String extractDtlsFingerprintFromSdp(String sdp) {
        if (sdp == null || sdp.isEmpty()) return "";
        Matcher m = SDP_FP_RE.matcher(sdp);
        return m.find() ? normalizeDtlsFingerprint(m.group(1)) : "";
    }

    public static GrantVerifyResult verifyWebRtcSignalEnvelope(
            Map<?, ?> envelope, String sigB64u, String hubPublicKey,
            String expectedSessionId, String sdp, String expectedFingerprint, Long nowSecOverride) {
        if (envelope == null) return new GrantVerifyResult(false, "ENVELOPE_INVALID", "Missing signaling envelope");
        PublicKey pub = loadEd25519PublicKey(hubPublicKey);
        if (pub == null) return new GrantVerifyResult(false, "NO_HUB_KEY", "Invalid Hub Ed25519 key");
        byte[] signingInput = (WEBRTC_SIGNAL_DOMAIN_PREFIX + canonicalJson(envelope)).getBytes(StandardCharsets.UTF_8);
        if (!verifyEd25519Signature(pub, signingInput, sigB64u)) {
            return new GrantVerifyResult(false, "MITM_BAD_SIGNAL_SIG", "WebRTC signaling envelope signature failed");
        }
        long nowSec = nowSecOverride != null ? nowSecOverride : Instant.now().getEpochSecond();
        Object expObj = envelope.get("exp");
        if (!(expObj instanceof Number) || nowSec > ((Number) expObj).longValue() + 2) {
            return new GrantVerifyResult(false, "SIGNAL_EXPIRED", "WebRTC signaling envelope expired");
        }
        if (expectedSessionId != null && !expectedSessionId.equals(String.valueOf(envelope.get("sessionId")))) {
            return new GrantVerifyResult(false, "SESSION_MISMATCH", "Session mismatch");
        }
        String envFp = String.valueOf(envelope.get("dtlsFingerprint") != null ? envelope.get("dtlsFingerprint") : "");
        if (sdp != null && !sdp.isEmpty()) {
            String sdpHash = bytesToHex(sha256(sdp.getBytes(StandardCharsets.UTF_8)));
            Object envHash = envelope.get("sdpSha256");
            if (envHash != null && !sdpHash.equalsIgnoreCase(String.valueOf(envHash))) {
                return new GrantVerifyResult(false, "MITM_SDP_TAMPERED", "SDP hash mismatch");
            }
            String sdpFp = extractDtlsFingerprintFromSdp(sdp);
            if (!envFp.isEmpty() && !sdpFp.isEmpty() && !envFp.replace(":", "").equalsIgnoreCase(sdpFp.replace(":", ""))) {
                return new GrantVerifyResult(false, "MITM_DTLS_MISMATCH", "SDP DTLS fingerprint mismatch");
            }
        }
        if (expectedFingerprint != null && !expectedFingerprint.isEmpty()) {
            String expFp = normalizeDtlsFingerprint(expectedFingerprint);
            if (expFp.isEmpty() || envFp.isEmpty() || !expFp.replace(":", "").equalsIgnoreCase(envFp.replace(":", ""))) {
                return new GrantVerifyResult(false, "MITM_DTLS_MISMATCH", "DTLS fingerprint mismatch");
            }
        }
        return new GrantVerifyResult(true, "OK", "");
    }

    public static int selectPaddingBucket(int totalLen) {
        for (int b : PADDING_BUCKETS) {
            if (totalLen <= b) return b;
        }
        return ((totalLen + LARGE_FRAME_STEP - 1) / LARGE_FRAME_STEP) * LARGE_FRAME_STEP;
    }

    public static byte[] padPayload(byte[] payload, boolean deterministicZeroPad) {
        if (payload.length > MAX_FRAME_PLAINTEXT_BYTES) throw new IllegalArgumentException("Payload too large");
        int minLen = 4 + payload.length;
        int bucket = selectPaddingBucket(minLen);
        byte[] out = new byte[bucket];
        ByteBuffer.wrap(out).putInt(payload.length);
        System.arraycopy(payload, 0, out, 4, payload.length);
        if (!deterministicZeroPad && bucket > minLen) {
            byte[] rand = new byte[bucket - minLen];
            RNG.nextBytes(rand);
            System.arraycopy(rand, 0, out, minLen, rand.length);
        }
        return out;
    }

    public static byte[] unpadPayload(byte[] padded) {
        if (padded.length < 4) throw new IllegalArgumentException("Truncated padded payload");
        int len = ByteBuffer.wrap(padded, 0, 4).getInt();
        if (len < 0 || len > MAX_FRAME_PLAINTEXT_BYTES || 4 + len > padded.length) {
            throw new IllegalArgumentException("Invalid padded payload length: " + len);
        }
        return Arrays.copyOfRange(padded, 4, 4 + len);
    }

    public static byte[] buildNonce(byte dirByte, int epoch, long seqNo) {
        if (dirByte != DIR_C2N && dirByte != DIR_N2C) throw new IllegalArgumentException("Invalid direction byte");
        if (epoch < 0 || epoch > 0xFFFFFF) throw new IllegalArgumentException("epoch out of range");
        if (seqNo <= 0L) throw new IllegalArgumentException("seqNo must be positive");
        byte[] nonce = new byte[NONCE_BYTES];
        nonce[0] = dirByte;
        nonce[1] = (byte) ((epoch >>> 16) & 0xFF);
        nonce[2] = (byte) ((epoch >>> 8) & 0xFF);
        nonce[3] = (byte) (epoch & 0xFF);
        ByteBuffer.wrap(nonce, 4, 8).putLong(seqNo);
        return nonce;
    }

    public static byte[] buildAad(String routeIdHex, byte dirByte, long seqNo, String clientPubHex) {
        String label = dirByte == DIR_C2N ? "c2n" : "n2c";
        String base = "RRM1|" + routeIdHex.toLowerCase(Locale.ROOT) + "|" + label + "|" + Long.toUnsignedString(seqNo);
        if (clientPubHex != null && !clientPubHex.isEmpty()) {
            base += "|" + clientPubHex.toLowerCase(Locale.ROOT);
        }
        return base.getBytes(StandardCharsets.UTF_8);
    }

    public static FrameHeader parseFrameHeader(byte[] frame) {
        if (frame.length < HEADER_BYTES) throw new IllegalArgumentException("Frame too short");
        for (int i = 0; i < 4; i++) {
            if (frame[i] != MAGIC[i]) throw new IllegalArgumentException("Invalid RRM1 magic");
        }
        byte version = frame[4];
        if (version != VERSION) throw new IllegalArgumentException("Unsupported RRM1 version: " + version);
        byte flags = frame[5];
        if (flags < FLAG_DATA || flags > FLAG_CLOSE) throw new IllegalArgumentException("Invalid frame flags");
        String routeId = bytesToHex(Arrays.copyOfRange(frame, 6, 22));
        byte dirByte = frame[22];
        if (dirByte != DIR_C2N && dirByte != DIR_N2C) throw new IllegalArgumentException("Invalid direction byte");
        int epoch = ((frame[23] & 0xFF) << 16) | ((frame[24] & 0xFF) << 8) | (frame[25] & 0xFF);
        long seqNo = ByteBuffer.wrap(frame, 26, 8).getLong();
        byte[] tag = Arrays.copyOfRange(frame, 34, 50);
        String clientPubHex = null;
        int ctOffset = HEADER_BYTES;
        if (flags == FLAG_HANDSHAKE) {
            if (frame.length < HEADER_BYTES + X25519_KEY_BYTES + PADDING_BUCKETS[0]) {
                throw new IllegalArgumentException("Handshake frame truncated");
            }
            clientPubHex = bytesToHex(Arrays.copyOfRange(frame, HEADER_BYTES, HEADER_BYTES + X25519_KEY_BYTES));
            ctOffset = HEADER_BYTES + X25519_KEY_BYTES;
        }
        byte[] ct = Arrays.copyOfRange(frame, ctOffset, frame.length);
        return new FrameHeader(version, flags, routeId, dirByte, epoch, seqNo, tag, clientPubHex, ct);
    }

    public static byte[] encryptFrame(
            byte[] key, String routeId, byte dirByte, int epoch, long seqNo,
            byte[] plaintext, byte flags, byte[] clientEphemeralPubKey, boolean deterministicZeroPad) {
        if (key == null || key.length != 32) throw new IllegalArgumentException("key must be 32 bytes");
        byte[] routeBuf = normalizeRouteId(routeId);
        String routeHex = bytesToHex(routeBuf);
        byte[] cPub = null;
        String cPubHex = null;
        if (flags == FLAG_HANDSHAKE) {
            if (clientEphemeralPubKey == null || clientEphemeralPubKey.length != 32) {
                throw new IllegalArgumentException("clientEphemeralPubKey required for FLAG_HANDSHAKE");
            }
            cPub = clientEphemeralPubKey;
            cPubHex = bytesToHex(cPub);
        }
        try {
            byte[] nonce = buildNonce(dirByte, epoch, seqNo);
            byte[] aad = buildAad(routeHex, dirByte, seqNo, cPubHex);
            byte[] padded = padPayload(plaintext, deterministicZeroPad);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
            cipher.updateAAD(aad);
            byte[] ctPlusTag = cipher.doFinal(padded);
            int ctLen = ctPlusTag.length - TAG_BYTES;
            byte[] header = new byte[HEADER_BYTES];
            System.arraycopy(MAGIC, 0, header, 0, 4);
            header[4] = VERSION;
            header[5] = flags;
            System.arraycopy(routeBuf, 0, header, 6, 16);
            header[22] = dirByte;
            header[23] = (byte) ((epoch >>> 16) & 0xFF);
            header[24] = (byte) ((epoch >>> 8) & 0xFF);
            header[25] = (byte) (epoch & 0xFF);
            ByteBuffer.wrap(header, 26, 8).putLong(seqNo);
            System.arraycopy(ctPlusTag, ctLen, header, 34, TAG_BYTES);

            int cPubLen = cPub != null ? cPub.length : 0;
            byte[] out = new byte[HEADER_BYTES + cPubLen + ctLen];
            System.arraycopy(header, 0, out, 0, HEADER_BYTES);
            if (cPub != null) System.arraycopy(cPub, 0, out, HEADER_BYTES, cPubLen);
            System.arraycopy(ctPlusTag, 0, out, HEADER_BYTES + cPubLen, ctLen);
            return out;
        } catch (Exception e) {
            throw new IllegalStateException("AES-256-GCM encryption failed", e);
        }
    }

    public static byte[] decryptFrame(
            byte[] key, byte[] frame, String expectedRouteId, Byte expectedDirByte,
            Integer expectedEpoch, long lastAcceptedSeqNo) {
        if (key == null || key.length != 32) throw new IllegalArgumentException("key must be 32 bytes");
        FrameHeader hdr = parseFrameHeader(frame);
        if (expectedRouteId != null && !expectedRouteId.equalsIgnoreCase(hdr.routeId)) {
            throw new RedRelayException("Route ID mismatch", 403, "ROUTE_MISMATCH");
        }
        if (expectedDirByte != null && hdr.dirByte != expectedDirByte) {
            throw new RedRelayException("Direction mismatch", 403, "DIRECTION_MISMATCH");
        }
        if (expectedEpoch != null && hdr.epoch != expectedEpoch) {
            throw new RedRelayException("Epoch mismatch", 403, "EPOCH_MISMATCH");
        }
        if (Long.compareUnsigned(hdr.seqNo, lastAcceptedSeqNo) <= 0) {
            throw new RedRelayException("Replay/reorder detected", 403, "REPLAY_DETECTED");
        }
        try {
            byte[] nonce = buildNonce(hdr.dirByte, hdr.epoch, hdr.seqNo);
            byte[] aad = buildAad(hdr.routeId, hdr.dirByte, hdr.seqNo, hdr.clientEphemeralPubKey);
            byte[] ctPlusTag = concat(hdr.ciphertext, hdr.tag);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
            cipher.updateAAD(aad);
            return unpadPayload(cipher.doFinal(ctPlusTag));
        } catch (RedRelayException e) {
            throw e;
        } catch (Exception e) {
            throw new RedRelayException("AES-256-GCM authentication failed", 403, "GCM_AUTH_FAIL", e);
        }
    }

    public static final class MeshSession {
        public final String role;
        public final String routeId;
        public final String sessionId;
        public final int epoch;
        public final byte[] c2nKey;
        public final byte[] n2cKey;
        public final byte[] confirmKey;
        public final byte sendDir;
        public final byte recvDir;
        public final byte[] sendKey;
        public final byte[] recvKey;
        public long sendSeqNo = 0L;
        public long lastAcceptedSeqNo = 0L;
        public volatile boolean closed = false;

        public MeshSession(String role, String routeId, String sessionId, byte[] sharedSecret, int epoch) {
            if (!"client".equals(role) && !"node".equals(role)) {
                throw new IllegalArgumentException("role must be client or node");
            }
            this.role = role;
            this.routeId = bytesToHex(normalizeRouteId(routeId));
            this.sessionId = sessionId;
            this.epoch = Math.max(1, Math.min(0xFFFFFF, epoch));
            SessionKeys keys = deriveSessionKeys(sharedSecret, this.routeId, this.sessionId);
            this.c2nKey = keys.c2nKey;
            this.n2cKey = keys.n2cKey;
            this.confirmKey = keys.confirmKey;
            this.sendDir = "client".equals(role) ? DIR_C2N : DIR_N2C;
            this.recvDir = "client".equals(role) ? DIR_N2C : DIR_C2N;
            this.sendKey = "client".equals(role) ? this.c2nKey : this.n2cKey;
            this.recvKey = "client".equals(role) ? this.n2cKey : this.c2nKey;
        }

        public synchronized byte[] encryptJson(Object obj, byte flags, byte[] clientPubKey) {
            if (closed) throw new RedRelayException("MeshSession is closed", 0, "SESSION_CLOSED");
            sendSeqNo += 1L;
            byte[] pt = Json.stringify(obj).getBytes(StandardCharsets.UTF_8);
            return encryptFrame(sendKey, routeId, sendDir, epoch, sendSeqNo, pt, flags, clientPubKey, false);
        }

        public synchronized byte[] decryptFrame(byte[] frame) {
            if (closed) throw new RedRelayException("MeshSession is closed", 0, "SESSION_CLOSED");
            FrameHeader hdr = parseFrameHeader(frame);
            byte[] pt = MeshCrypto.decryptFrame(recvKey, frame, routeId, recvDir, epoch, lastAcceptedSeqNo);
            lastAcceptedSeqNo = hdr.seqNo;
            return pt;
        }

        public Object decryptJson(byte[] frame) {
            byte[] pt = decryptFrame(frame);
            return Json.parse(new String(pt, StandardCharsets.UTF_8));
        }

        public void close() {
            closed = true;
            Arrays.fill(c2nKey, (byte) 0);
            Arrays.fill(n2cKey, (byte) 0);
            Arrays.fill(confirmKey, (byte) 0);
        }
    }
}
