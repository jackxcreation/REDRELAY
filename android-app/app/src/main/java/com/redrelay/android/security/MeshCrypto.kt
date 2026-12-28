package com.redrelay.android.security

import org.bouncycastle.crypto.agreement.X25519Agreement
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.params.X25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.TreeMap
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * RedRelay Zero-Trust Mesh Cryptography Module (RRM1)
 *
 * Byte-for-byte wire-compatible with:
 *   - central-hub/src/mesh-crypto.js
 *   - redrelay/src/mesh-crypto.js
 *   - redrelay-sdk/src/mesh-crypto.js
 *
 * Uses BouncyCastle (already bundled via bcprov-jdk18on:1.79) for X25519,
 * Ed25519, and HKDF-SHA256, and JCE AES/GCM/NoPadding for AES-256-GCM.
 */
object MeshCrypto {
    val MAGIC: ByteArray = byteArrayOf(0x52, 0x52, 0x4D, 0x31) // "RRM1"
    const val VERSION: Byte = 0x01

    const val FLAG_DATA: Byte = 0x01
    const val FLAG_HANDSHAKE: Byte = 0x02
    const val FLAG_KEY_CONFIRM: Byte = 0x03
    const val FLAG_CLOSE: Byte = 0x04

    const val DIR_C2N: Byte = 0x01
    const val DIR_N2C: Byte = 0x02

    const val HEADER_BYTES = 50
    const val X25519_KEY_BYTES = 32
    const val ROUTE_ID_BYTES = 16
    const val TAG_BYTES = 16
    const val NONCE_BYTES = 12

    val PADDING_BUCKETS = intArrayOf(256, 1024, 4096, 16384)
    const val LARGE_FRAME_STEP = 4096
    const val MAX_FRAME_PLAINTEXT_BYTES = 2 * 1024 * 1024

    const val GRANT_DOMAIN_PREFIX = "REDRELAY-MESH-GRANT-V1\n"
    const val WEBRTC_SIGNAL_DOMAIN_PREFIX = "REDRELAY-WEBRTC-SIGNAL-V1\n"
    const val VIOLATION_DOMAIN_PREFIX = "REDRELAY-INTEGRITY-VIOLATION-V1\n"
    const val DEFAULT_GRANT_ISSUER = "redrelay-hub"
    const val DEFAULT_GRANT_AUDIENCE = "redrelay-mesh"
    const val MAX_GRANT_TTL_SEC = 30L

    private val secureRandom = SecureRandom()
    private val zero32 = ByteArray(32)
    private val ed25519SpkiHeader = hexToBytes("302a300506032b6570032100")

    data class X25519KeyPair(
        val publicKey: ByteArray,
        val privateKey: ByteArray
    ) {
        val publicKeyHex: String get() = bytesToHex(publicKey)
        val privateKeyHex: String get() = bytesToHex(privateKey)
    }

    data class Ed25519KeyPair(
        val publicKey: ByteArray,
        val privateKey: ByteArray
    ) {
        val publicKeyHex: String get() = bytesToHex(publicKey)
        val privateKeyHex: String get() = bytesToHex(privateKey)
    }

    data class DerivedSessionKeys(
        val routeId: String,
        val sessionId: String,
        val c2nKey: ByteArray,
        val n2cKey: ByteArray,
        val confirmKey: ByteArray
    )

    data class ParsedFrameHeader(
        val version: Byte,
        val flags: Byte,
        val routeId: String,
        val dirByte: Byte,
        val direction: String,
        val epoch: Int,
        val seqNo: Long,
        val tag: ByteArray,
        val clientEphemeralPubKey: String?,
        val ciphertext: ByteArray
    )

    data class DecryptedFrame(
        val header: ParsedFrameHeader,
        val plaintext: ByteArray
    )

    data class GrantVerificationResult(
        val ok: Boolean,
        val code: String = "",
        val error: String = ""
    )

    class MeshCryptoException(val code: String, message: String, cause: Throwable? = null) :
        RuntimeException(message, cause)

    // =========================================================================
    // Encoding & constant-time helpers
    // =========================================================================

    fun bytesToHex(bytes: ByteArray): String {
        val chars = "0123456789abcdef"
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            out[i * 2] = chars[v ushr 4]
            out[i * 2 + 1] = chars[v and 0x0F]
        }
        return String(out)
    }

    fun hexToBytes(hex: String): ByteArray {
        val clean = hex.trim().lowercase()
        require(clean.length % 2 == 0) { "Hex string must have even length" }
        val out = ByteArray(clean.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(clean[i * 2], 16)
            val lo = Character.digit(clean[i * 2 + 1], 16)
            require(hi >= 0 && lo >= 0) { "Invalid hex character" }
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    fun base64UrlEncodeNoPad(bytes: ByteArray): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun base64UrlDecode(str: String): ByteArray =
        Base64.getUrlDecoder().decode(str)

    fun constantTimeEquals(a: ByteArray, b: ByteArray): Boolean =
        MessageDigest.isEqual(a, b)

    fun constantTimeHexEquals(a: String, b: String): Boolean {
        val ah = a.trim().lowercase()
        val bh = b.trim().lowercase()
        if (ah.length != bh.length || ah.isEmpty()) return false
        return try {
            constantTimeEquals(hexToBytes(ah), hexToBytes(bh))
        } catch (_: IllegalArgumentException) {
            false
        }
    }

    fun generateRouteId(): String {
        val buf = ByteArray(ROUTE_ID_BYTES)
        secureRandom.nextBytes(buf)
        return bytesToHex(buf)
    }

    fun normalizeRouteIdBytes(routeId: String): ByteArray {
        val s = routeId.trim().lowercase()
        require(s.length == ROUTE_ID_BYTES * 2 && s.all { it in '0'..'9' || it in 'a'..'f' }) {
            "routeId must be 32 lowercase hex chars (16 bytes)"
        }
        return hexToBytes(s)
    }

    fun decodeRaw32(input: String, label: String = "key"): ByteArray {
        val s = input.trim()
        if (s.length == 64 && s.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
            return hexToBytes(s)
        }
        val b = runCatching { base64UrlDecode(s) }.getOrNull()
        if (b != null && b.size == 32) return b
        val b2 = runCatching { Base64.getDecoder().decode(s) }.getOrNull()
        if (b2 != null && b2.size == 32) return b2
        throw IllegalArgumentException("$label must be a 32-byte key (hex or base64url)")
    }

    // =========================================================================
    // Canonical JSON (matches JS canonicalJson recursively sorted keys)
    // =========================================================================

    fun canonicalJson(value: Any?): String {
        val sb = StringBuilder()
        appendCanonical(sb, value)
        return sb.toString()
    }

    private fun appendCanonical(sb: StringBuilder, value: Any?) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(if (value) "true" else "false")
            is Int, is Long, is Short, is Byte -> sb.append(value.toString())
            is Double -> {
                if (value.isFinite() && value == kotlin.math.floor(value) && kotlin.math.abs(value) < 9e15) {
                    sb.append(value.toLong().toString())
                } else {
                    sb.append(value.toString())
                }
            }
            is Float -> sb.append(value.toString())
            is String -> appendJsonString(sb, value)
            is Map<*, *> -> {
                val sorted = TreeMap<String, Any?>()
                for ((k, v) in value) {
                    if (k != null && v != null) {
                        sorted[k.toString()] = v
                    } else if (k != null) {
                        sorted[k.toString()] = null
                    }
                }
                sb.append('{')
                var first = true
                for ((k, v) in sorted) {
                    if (!first) sb.append(',')
                    first = false
                    appendJsonString(sb, k)
                    sb.append(':')
                    appendCanonical(sb, v)
                }
                sb.append('}')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    appendCanonical(sb, item)
                }
                sb.append(']')
            }
            is IntArray -> appendCanonical(sb, value.toList())
            is Array<*> -> appendCanonical(sb, value.toList())
            else -> appendJsonString(sb, value.toString())
        }
    }

    private fun appendJsonString(sb: StringBuilder, s: String) {
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append(String.format("\\u%04x", ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    // =========================================================================
    // X25519 Ephemeral ECDH
    // =========================================================================

    fun generateX25519KeyPair(): X25519KeyPair {
        val priv = X25519PrivateKeyParameters(secureRandom)
        val pub = priv.generatePublicKey()
        return X25519KeyPair(publicKey = pub.encoded, privateKey = priv.encoded)
    }

    fun x25519PublicKeyFromPrivate(rawPriv: ByteArray): ByteArray {
        require(rawPriv.size == 32) { "X25519 private key must be 32 bytes" }
        return X25519PrivateKeyParameters(rawPriv, 0).generatePublicKey().encoded
    }

    fun computeX25519SharedSecret(rawPriv: ByteArray, rawPeerPub: ByteArray): ByteArray {
        require(rawPriv.size == 32) { "X25519 private key must be 32 bytes" }
        require(rawPeerPub.size == 32) { "X25519 peer public key must be 32 bytes" }
        val agreement = X25519Agreement()
        agreement.init(X25519PrivateKeyParameters(rawPriv, 0))
        val secret = ByteArray(agreement.agreementSize)
        agreement.calculateAgreement(X25519PublicKeyParameters(rawPeerPub, 0), secret, 0)
        if (secret.size != 32 || constantTimeEquals(secret, zero32)) {
            throw MeshCryptoException("LOW_ORDER_POINT", "Invalid X25519 shared secret (all-zero rejected)")
        }
        return secret
    }

    // =========================================================================
    // HKDF-SHA256 Directional Key Derivation
    // =========================================================================

    fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int = 32): ByteArray {
        val hkdf = HKDFBytesGenerator(SHA256Digest())
        hkdf.init(HKDFParameters(ikm, salt, info))
        val out = ByteArray(length)
        hkdf.generateBytes(out, 0, length)
        return out
    }

    fun deriveSessionKeys(sharedSecret: ByteArray, routeId: String, sessionId: String): DerivedSessionKeys {
        require(sharedSecret.size == 32 && !constantTimeEquals(sharedSecret, zero32)) {
            "Invalid sharedSecret"
        }
        val routeHex = bytesToHex(normalizeRouteIdBytes(routeId))
        val sid = sessionId.trim()
        require(sid.isNotEmpty()) { "sessionId is required" }

        val salt = MessageDigest.getInstance("SHA-256")
            .digest("$routeHex:$sid".toByteArray(Charsets.UTF_8))
        val c2nKey = hkdfSha256(sharedSecret, salt, "redrelay-mesh-v1:client->node".toByteArray(Charsets.UTF_8), 32)
        val n2cKey = hkdfSha256(sharedSecret, salt, "redrelay-mesh-v1:node->client".toByteArray(Charsets.UTF_8), 32)
        val confirmKey = hkdfSha256(sharedSecret, salt, "redrelay-mesh-v1:key-confirm".toByteArray(Charsets.UTF_8), 32)
        return DerivedSessionKeys(routeHex, sid, c2nKey, n2cKey, confirmKey)
    }

    fun computeHandshakeConfirmTag(
        confirmKey: ByteArray,
        routeId: String,
        sessionId: String,
        clientEphemeralPubKeyHex: String,
        targetNodePubKeyHex: String,
        role: String
    ): String {
        val routeHex = bytesToHex(normalizeRouteIdBytes(routeId))
        val cPub = bytesToHex(decodeRaw32(clientEphemeralPubKeyHex, "clientEphemeralPubKey"))
        val nPub = bytesToHex(decodeRaw32(targetNodePubKeyHex, "targetNodePubKey"))
        val label = if (role == "client") "client-confirm" else "node-ready"
        val msg = "$label:$routeHex:$sessionId:$cPub:$nPub".toByteArray(Charsets.UTF_8)
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(confirmKey, "HmacSHA256"))
        return bytesToHex(mac.doFinal(msg))
    }

    // =========================================================================
    // Ed25519 Grant Signing & Verification
    // =========================================================================

    fun generateEd25519KeyPair(): Ed25519KeyPair {
        val priv = Ed25519PrivateKeyParameters(secureRandom)
        val pub = priv.generatePublicKey()
        return Ed25519KeyPair(pub.encoded, priv.encoded)
    }

    fun parseEd25519PublicKeyRaw(keyInput: String): ByteArray {
        val s = keyInput.trim()
        if (s.contains("-----BEGIN")) {
            val b64 = s.lines()
                .filter { !it.startsWith("-----") && it.isNotBlank() }
                .joinToString("")
            val der = Base64.getDecoder().decode(b64)
            if (der.size == 44 && der.copyOfRange(0, 12).contentEquals(ed25519SpkiHeader)) {
                return der.copyOfRange(12, 44)
            }
            if (der.size >= 32) {
                return der.copyOfRange(der.size - 32, der.size)
            }
            throw IllegalArgumentException("Invalid Ed25519 SPKI PEM")
        }
        return decodeRaw32(s, "Ed25519 public key")
    }

    fun signRelaySessionGrant(grant: Map<String, Any?>, rawEd25519PrivateKey: ByteArray): String {
        val priv = Ed25519PrivateKeyParameters(rawEd25519PrivateKey, 0)
        val signer = Ed25519Signer()
        signer.init(true, priv)
        val input = (GRANT_DOMAIN_PREFIX + canonicalJson(grant)).toByteArray(Charsets.UTF_8)
        signer.update(input, 0, input.size)
        return base64UrlEncodeNoPad(signer.generateSignature())
    }

    fun verifyRelaySessionGrant(
        grant: Map<String, Any?>,
        signatureB64Url: String,
        hubPublicKeyInput: String,
        expectedRouteId: String? = null,
        expectedClientPubKeyHex: String? = null,
        expectedNodePubKeyHex: String? = null,
        nowSec: Long = System.currentTimeMillis() / 1000L,
        clockSkewSec: Long = 5L,
        usedJtis: MutableSet<String>? = null
    ): GrantVerificationResult {
        if (signatureB64Url.isBlank() || !signatureB64Url.all { it.isLetterOrDigit() || it == '-' || it == '_' }) {
            return GrantVerificationResult(false, "SIG_MALFORMED", "Malformed Ed25519 signature")
        }
        val sigBytes = runCatching { base64UrlDecode(signatureB64Url) }.getOrNull()
            ?: return GrantVerificationResult(false, "SIG_DECODE", "Failed to decode signature")
        if (sigBytes.size != 64) {
            return GrantVerificationResult(false, "SIG_LENGTH", "Invalid Ed25519 signature length")
        }
        val pubRaw = runCatching { parseEd25519PublicKeyRaw(hubPublicKeyInput) }.getOrNull()
            ?: return GrantVerificationResult(false, "NO_HUB_KEY", "Invalid Hub Ed25519 public key")

        val signer = Ed25519Signer()
        signer.init(false, Ed25519PublicKeyParameters(pubRaw, 0))
        val input = (GRANT_DOMAIN_PREFIX + canonicalJson(grant)).toByteArray(Charsets.UTF_8)
        signer.update(input, 0, input.size)
        if (!signer.verifySignature(sigBytes)) {
            return GrantVerificationResult(false, "MITM_BAD_SIGNATURE", "RelaySessionGrant signature verification failed")
        }

        if (grant["iss"]?.toString() != DEFAULT_GRANT_ISSUER) {
            return GrantVerificationResult(false, "BAD_ISSUER", "Invalid grant issuer")
        }
        if (grant["aud"]?.toString() != DEFAULT_GRANT_AUDIENCE) {
            return GrantVerificationResult(false, "BAD_AUDIENCE", "Invalid grant audience")
        }
        val gRoute = grant["routeId"]?.toString().orEmpty()
        val gClient = grant["clientEphemeralPubKey"]?.toString().orEmpty()
        val gNode = grant["targetNodePubKey"]?.toString().orEmpty()
        val gSid = grant["sessionId"]?.toString().orEmpty()
        if (gRoute.isEmpty() || gClient.isEmpty() || gNode.isEmpty() || gSid.isEmpty()) {
            return GrantVerificationResult(false, "MISSING_BINDING", "Grant missing required binding fields")
        }
        val iat = (grant["iat"] as? Number)?.toLong()
            ?: return GrantVerificationResult(false, "BAD_TIMESTAMPS", "Grant missing iat")
        val exp = (grant["exp"] as? Number)?.toLong()
            ?: return GrantVerificationResult(false, "BAD_TIMESTAMPS", "Grant missing exp")
        if (nowSec >= exp + clockSkewSec) {
            return GrantVerificationResult(false, "GRANT_EXPIRED", "RelaySessionGrant expired")
        }
        if (iat > nowSec + clockSkewSec) {
            return GrantVerificationResult(false, "GRANT_NOT_YET_VALID", "RelaySessionGrant not yet valid")
        }
        if (exp - iat > MAX_GRANT_TTL_SEC + 5L) {
            return GrantVerificationResult(false, "GRANT_TTL_TOO_LONG", "Grant TTL exceeds 30s")
        }
        if (expectedRouteId != null && !constantTimeHexEquals(gRoute, expectedRouteId)) {
            return GrantVerificationResult(false, "MITM_ROUTE_MISMATCH", "Grant routeId mismatch")
        }
        if (expectedClientPubKeyHex != null && !constantTimeHexEquals(gClient, expectedClientPubKeyHex)) {
            return GrantVerificationResult(false, "MITM_CLIENT_KEY_SWAP", "Client ephemeral pubkey mismatch (MITM blocked)")
        }
        if (expectedNodePubKeyHex != null && !constantTimeHexEquals(gNode, expectedNodePubKeyHex)) {
            return GrantVerificationResult(false, "MITM_NODE_KEY_SWAP", "Target node pubkey mismatch (MITM blocked)")
        }
        val jti = grant["jti"]?.toString().orEmpty()
        if (usedJtis != null && jti.isNotEmpty()) {
            if (!usedJtis.add(jti)) {
                return GrantVerificationResult(false, "REPLAY_JTI", "Grant jti already consumed")
            }
        }
        return GrantVerificationResult(true)
    }

    fun normalizeDtlsFingerprint(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val cleaned = raw.trim().replace(Regex("^sha-256\\s+", RegexOption.IGNORE_CASE), "").lowercase()
        val re = Regex("^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$")
        return if (re.matches(cleaned)) cleaned else ""
    }

    fun extractDtlsFingerprintFromSdp(sdp: String?): String {
        if (sdp.isNullOrBlank()) return ""
        val re = Regex("^a=fingerprint:sha-256\\s+([0-9a-fA-F:]{95})\\s*$", RegexOption.MULTILINE)
        val match = re.find(sdp) ?: return ""
        return normalizeDtlsFingerprint(match.groupValues[1])
    }

    fun verifyWebRtcSignalEnvelope(
        envelope: Map<String, Any?>,
        signatureB64Url: String,
        hubPublicKeyInput: String,
        expectedSessionId: String? = null,
        sdp: String? = null,
        expectedFingerprint: String? = null,
        nowSec: Long = System.currentTimeMillis() / 1000L,
        clockSkewSec: Long = 2L
    ): GrantVerificationResult {
        if (signatureB64Url.isBlank()) {
            return GrantVerificationResult(false, "SIG_MALFORMED", "Empty signaling signature")
        }
        val sigBytes = runCatching { base64UrlDecode(signatureB64Url) }.getOrNull()
            ?: return GrantVerificationResult(false, "SIG_DECODE", "Failed to decode signaling signature")
        if (sigBytes.size != 64) {
            return GrantVerificationResult(false, "SIG_LENGTH", "Invalid Ed25519 signature length")
        }
        val pubRaw = runCatching { parseEd25519PublicKeyRaw(hubPublicKeyInput) }.getOrNull()
            ?: return GrantVerificationResult(false, "NO_HUB_KEY", "Invalid Hub Ed25519 public key")

        val signer = Ed25519Signer()
        signer.init(false, Ed25519PublicKeyParameters(pubRaw, 0))
        val input = (WEBRTC_SIGNAL_DOMAIN_PREFIX + canonicalJson(envelope)).toByteArray(Charsets.UTF_8)
        signer.update(input, 0, input.size)
        if (!signer.verifySignature(sigBytes)) {
            return GrantVerificationResult(false, "MITM_BAD_SIGNAL_SIG", "WebRTC signaling envelope signature failed")
        }
        val exp = (envelope["exp"] as? Number)?.toLong()
            ?: return GrantVerificationResult(false, "BAD_TIMESTAMPS", "Missing exp")
        if (nowSec > exp + clockSkewSec) {
            return GrantVerificationResult(false, "SIGNAL_EXPIRED", "WebRTC signaling envelope expired")
        }
        if (expectedSessionId != null && envelope["sessionId"]?.toString() != expectedSessionId) {
            return GrantVerificationResult(false, "SESSION_MISMATCH", "WebRTC session mismatch")
        }
        if (!sdp.isNullOrEmpty()) {
            val sdpHash = bytesToHex(MessageDigest.getInstance("SHA-256").digest(sdp.toByteArray(Charsets.UTF_8)))
            val envHash = envelope["sdpSha256"]?.toString().orEmpty()
            if (envHash.isNotEmpty() && !constantTimeHexEquals(envHash, sdpHash)) {
                return GrantVerificationResult(false, "MITM_SDP_TAMPERED", "SDP hash mismatch")
            }
            val sdpFp = extractDtlsFingerprintFromSdp(sdp)
            val envFp = envelope["dtlsFingerprint"]?.toString().orEmpty()
            if (envFp.isNotEmpty() && sdpFp.isNotEmpty() && !constantTimeHexEquals(envFp.replace(":", ""), sdpFp.replace(":", ""))) {
                return GrantVerificationResult(false, "MITM_DTLS_MISMATCH", "SDP DTLS fingerprint mismatch")
            }
        }
        if (!expectedFingerprint.isNullOrBlank()) {
            val expNorm = normalizeDtlsFingerprint(expectedFingerprint)
            val envFp = envelope["dtlsFingerprint"]?.toString().orEmpty()
            if (expNorm.isEmpty() || envFp.isEmpty() || !constantTimeHexEquals(expNorm.replace(":", ""), envFp.replace(":", ""))) {
                return GrantVerificationResult(false, "MITM_DTLS_MISMATCH", "Expected DTLS fingerprint mismatch")
            }
        }
        return GrantVerificationResult(true)
    }

    // =========================================================================
    // Traffic-Analysis Padding (256B / 1KB / 4KB / 16KB + 4KB increments)
    // =========================================================================

    fun selectPaddingBucket(totalLen: Int): Int {
        for (b in PADDING_BUCKETS) {
            if (totalLen <= b) return b
        }
        return ((totalLen + LARGE_FRAME_STEP - 1) / LARGE_FRAME_STEP) * LARGE_FRAME_STEP
    }

    fun padPayload(rawPayload: ByteArray, deterministicZeroPad: Boolean = false): ByteArray {
        require(rawPayload.size <= MAX_FRAME_PLAINTEXT_BYTES) { "Mesh plaintext exceeds max frame size" }
        val minLen = 4 + rawPayload.size
        val bucketSize = selectPaddingBucket(minLen)
        val out = ByteArray(bucketSize)
        out[0] = ((rawPayload.size ushr 24) and 0xFF).toByte()
        out[1] = ((rawPayload.size ushr 16) and 0xFF).toByte()
        out[2] = ((rawPayload.size ushr 8) and 0xFF).toByte()
        out[3] = (rawPayload.size and 0xFF).toByte()
        System.arraycopy(rawPayload, 0, out, 4, rawPayload.size)
        if (bucketSize > minLen && !deterministicZeroPad) {
            val pad = ByteArray(bucketSize - minLen)
            secureRandom.nextBytes(pad)
            System.arraycopy(pad, 0, out, minLen, pad.size)
        }
        return out
    }

    fun unpadPayload(paddedBuf: ByteArray): ByteArray {
        if (paddedBuf.size < 4) throw MeshCryptoException("BAD_PADDING", "Truncated padded payload")
        val len = ((paddedBuf[0].toInt() and 0xFF) shl 24) or
            ((paddedBuf[1].toInt() and 0xFF) shl 16) or
            ((paddedBuf[2].toInt() and 0xFF) shl 8) or
            (paddedBuf[3].toInt() and 0xFF)
        if (len < 0 || len > MAX_FRAME_PLAINTEXT_BYTES || 4 + len > paddedBuf.size) {
            throw MeshCryptoException("BAD_PADDING", "Invalid padded payload length: $len")
        }
        return paddedBuf.copyOfRange(4, 4 + len)
    }

    // =========================================================================
    // Deterministic 12-byte Nonce, AAD, AES-256-GCM Binary Framing
    // =========================================================================

    fun buildNonce(direction: Byte, epoch: Int, seqNo: Long): ByteArray {
        require(direction == DIR_C2N || direction == DIR_N2C) { "Invalid direction byte" }
        require(epoch in 0..0xFFFFFF) { "epoch must be 0..16777215" }
        require(seqNo > 0L) { "seqNo must be positive" }
        val buf = ByteBuffer.allocate(NONCE_BYTES)
        buf.put(direction)
        buf.put(((epoch ushr 16) and 0xFF).toByte())
        buf.put(((epoch ushr 8) and 0xFF).toByte())
        buf.put((epoch and 0xFF).toByte())
        buf.putLong(seqNo)
        return buf.array()
    }

    fun buildAad(routeId: String, direction: Byte, seqNo: Long, clientEphemeralPubKeyHex: String? = null): ByteArray {
        val routeHex = bytesToHex(normalizeRouteIdBytes(routeId))
        val dirLabel = if (direction == DIR_C2N) "c2n" else "n2c"
        val base = "RRM1|$routeHex|$dirLabel|$seqNo"
        val full = if (!clientEphemeralPubKeyHex.isNullOrBlank()) {
            "$base|${clientEphemeralPubKeyHex.lowercase()}"
        } else {
            base
        }
        return full.toByteArray(Charsets.UTF_8)
    }

    fun parseFrameHeader(frame: ByteArray): ParsedFrameHeader {
        if (frame.size < HEADER_BYTES) throw MeshCryptoException("FRAME_SHORT", "Frame too short (${frame.size})")
        if (!constantTimeEquals(frame.copyOfRange(0, 4), MAGIC)) {
            throw MeshCryptoException("BAD_MAGIC", "Invalid mesh frame magic")
        }
        val ver = frame[4]
        if (ver != VERSION) throw MeshCryptoException("BAD_VERSION", "Unsupported mesh version: $ver")
        val flags = frame[5]
        if (flags < FLAG_DATA || flags > FLAG_CLOSE) throw MeshCryptoException("BAD_FLAGS", "Invalid frame flags: $flags")
        val routeId = bytesToHex(frame.copyOfRange(6, 22))
        val dirByte = frame[22]
        if (dirByte != DIR_C2N && dirByte != DIR_N2C) throw MeshCryptoException("BAD_DIR", "Invalid direction byte")
        val epoch = ((frame[23].toInt() and 0xFF) shl 16) or
            ((frame[24].toInt() and 0xFF) shl 8) or
            (frame[25].toInt() and 0xFF)
        val seqNo = ByteBuffer.wrap(frame, 26, 8).long
        val tag = frame.copyOfRange(34, 50)
        var clientEphHex: String? = null
        var ctOffset = HEADER_BYTES
        if (flags == FLAG_HANDSHAKE) {
            if (frame.size < HEADER_BYTES + X25519_KEY_BYTES + PADDING_BUCKETS[0]) {
                throw MeshCryptoException("HANDSHAKE_SHORT", "Handshake frame truncated")
            }
            clientEphHex = bytesToHex(frame.copyOfRange(HEADER_BYTES, HEADER_BYTES + X25519_KEY_BYTES))
            ctOffset = HEADER_BYTES + X25519_KEY_BYTES
        }
        val ct = frame.copyOfRange(ctOffset, frame.size)
        if (ct.isEmpty()) throw MeshCryptoException("EMPTY_CT", "Empty ciphertext")
        return ParsedFrameHeader(
            version = ver,
            flags = flags,
            routeId = routeId,
            dirByte = dirByte,
            direction = if (dirByte == DIR_C2N) "c2n" else "n2c",
            epoch = epoch,
            seqNo = seqNo,
            tag = tag,
            clientEphemeralPubKey = clientEphHex,
            ciphertext = ct
        )
    }

    fun peekRouteId(frame: ByteArray): String? {
        if (frame.size < HEADER_BYTES) return null
        if (frame[0] != MAGIC[0] || frame[1] != MAGIC[1] || frame[2] != MAGIC[2] || frame[3] != MAGIC[3]) return null
        if (frame[4] != VERSION) return null
        return bytesToHex(frame.copyOfRange(6, 22))
    }

    fun encryptFrame(
        key: ByteArray,
        routeId: String,
        direction: Byte,
        epoch: Int,
        seqNo: Long,
        plaintext: ByteArray,
        flags: Byte = FLAG_DATA,
        clientEphemeralPubKey: ByteArray? = null,
        deterministicZeroPad: Boolean = false
    ): ByteArray {
        require(key.size == 32) { "AES-256-GCM key must be 32 bytes" }
        val routeBytes = normalizeRouteIdBytes(routeId)
        val clientHex = if (flags == FLAG_HANDSHAKE) {
            require(clientEphemeralPubKey != null && clientEphemeralPubKey.size == 32) {
                "clientEphemeralPubKey (32 bytes) required for handshake frame"
            }
            bytesToHex(clientEphemeralPubKey)
        } else null

        val nonce = buildNonce(direction, epoch, seqNo)
        val aad = buildAad(routeId, direction, seqNo, clientHex)
        val padded = padPayload(plaintext, deterministicZeroPad)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
        cipher.updateAAD(aad)
        val ctWithTag = cipher.doFinal(padded)
        val ctLen = ctWithTag.size - TAG_BYTES
        val ct = ctWithTag.copyOfRange(0, ctLen)
        val tag = ctWithTag.copyOfRange(ctLen, ctWithTag.size)

        val extra = if (clientEphemeralPubKey != null && flags == FLAG_HANDSHAKE) X25519_KEY_BYTES else 0
        val out = ByteBuffer.allocate(HEADER_BYTES + extra + ct.size)
        out.put(MAGIC)
        out.put(VERSION)
        out.put(flags)
        out.put(routeBytes)
        out.put(direction)
        out.put(((epoch ushr 16) and 0xFF).toByte())
        out.put(((epoch ushr 8) and 0xFF).toByte())
        out.put((epoch and 0xFF).toByte())
        out.putLong(seqNo)
        out.put(tag)
        if (extra > 0 && clientEphemeralPubKey != null) out.put(clientEphemeralPubKey)
        out.put(ct)
        return out.array()
    }

    fun decryptFrame(
        key: ByteArray,
        frame: ByteArray,
        expectedRouteId: String? = null,
        expectedDirection: Byte? = null,
        expectedEpoch: Int? = null,
        lastAcceptedSeqNo: Long? = null
    ): DecryptedFrame {
        require(key.size == 32) { "AES-256-GCM key must be 32 bytes" }
        val hdr = parseFrameHeader(frame)

        if (expectedRouteId != null && !constantTimeHexEquals(hdr.routeId, expectedRouteId)) {
            throw MeshCryptoException("ROUTE_MISMATCH", "Route ID mismatch")
        }
        if (expectedDirection != null && hdr.dirByte != expectedDirection) {
            throw MeshCryptoException("DIRECTION_MISMATCH", "Direction mismatch")
        }
        if (expectedEpoch != null && hdr.epoch != expectedEpoch) {
            throw MeshCryptoException("EPOCH_MISMATCH", "Epoch mismatch")
        }
        if (lastAcceptedSeqNo != null && hdr.seqNo <= lastAcceptedSeqNo) {
            throw MeshCryptoException("REPLAY_DETECTED", "Replay/reorder detected: seqNo=${hdr.seqNo} <= lastAccepted=$lastAcceptedSeqNo")
        }

        val nonce = buildNonce(hdr.dirByte, hdr.epoch, hdr.seqNo)
        val aad = buildAad(hdr.routeId, hdr.dirByte, hdr.seqNo, hdr.clientEphemeralPubKey)
        val ctWithTag = ByteArray(hdr.ciphertext.size + TAG_BYTES)
        System.arraycopy(hdr.ciphertext, 0, ctWithTag, 0, hdr.ciphertext.size)
        System.arraycopy(hdr.tag, 0, ctWithTag, hdr.ciphertext.size, TAG_BYTES)

        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
            cipher.updateAAD(aad)
            val padded = cipher.doFinal(ctWithTag)
            DecryptedFrame(hdr, unpadPayload(padded))
        } catch (e: AEADBadTagException) {
            throw MeshCryptoException("GCM_AUTH_FAIL", "AES-256-GCM authentication failed (tampered or forged frame)", e)
        } catch (e: MeshCryptoException) {
            throw e
        } catch (e: Exception) {
            throw MeshCryptoException("GCM_AUTH_FAIL", "AES-256-GCM decryption failed", e)
        }
    }

    // =========================================================================
    // Signed Integrity Violation Report (Node -> Hub Control Plane)
    // =========================================================================

    fun signIntegrityViolationHmac(
        relayId: String,
        routeId: String,
        sessionId: String,
        nodeId: String,
        reason: String,
        detail: String,
        seqNo: String,
        ts: Long,
        nodeSecret: String
    ): Map<String, Any> {
        val payload = linkedMapOf<String, Any>(
            "type" to "relay_integrity_violation",
            "relayId" to relayId,
            "routeId" to routeId,
            "sessionId" to sessionId,
            "nodeId" to nodeId,
            "reason" to reason.take(64),
            "detail" to detail.take(200),
            "seqNo" to seqNo,
            "ts" to ts
        )
        val signingBytes = (VIOLATION_DOMAIN_PREFIX + canonicalJson(payload)).toByteArray(Charsets.UTF_8)
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(nodeSecret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        payload["sigAlg"] = "hmac-sha256"
        payload["signature"] = bytesToHex(mac.doFinal(signingBytes))
        return payload
    }

    // =========================================================================
    // Stateful MeshSession with Strict Monotonic Counter Anti-Replay
    // =========================================================================

    class MeshSession(
        val role: String,
        val routeId: String,
        val sessionId: String,
        sharedSecret: ByteArray,
        val epoch: Int = 1,
        private val deterministicZeroPad: Boolean = false
    ) {
        private val keys: DerivedSessionKeys
        private val sendDir: Byte
        private val recvDir: Byte
        private val sendKey: ByteArray
        private val recvKey: ByteArray
        private var sendSeqNo: Long = 0L
        var lastAcceptedSeqNo: Long = 0L
            private set
        @Volatile
        private var closed = false

        init {
            require(role == "client" || role == "node") { "role must be client or node" }
            keys = deriveSessionKeys(sharedSecret, routeId, sessionId)
            sendDir = if (role == "client") DIR_C2N else DIR_N2C
            recvDir = if (role == "client") DIR_N2C else DIR_C2N
            sendKey = if (role == "client") keys.c2nKey else keys.n2cKey
            recvKey = if (role == "client") keys.n2cKey else keys.c2nKey
        }

        val confirmKey: ByteArray get() = keys.confirmKey.copyOf()

        @Synchronized
        fun encrypt(plaintext: ByteArray, flags: Byte = FLAG_DATA, clientEphemeralPubKey: ByteArray? = null): ByteArray {
            check(!closed) { "MeshSession is closed" }
            sendSeqNo += 1L
            return encryptFrame(
                key = sendKey,
                routeId = keys.routeId,
                direction = sendDir,
                epoch = epoch,
                seqNo = sendSeqNo,
                plaintext = plaintext,
                flags = flags,
                clientEphemeralPubKey = clientEphemeralPubKey,
                deterministicZeroPad = deterministicZeroPad
            )
        }

        @Synchronized
        fun decrypt(frame: ByteArray): DecryptedFrame {
            if (closed) throw MeshCryptoException("SESSION_CLOSED", "MeshSession is closed")
            val out = decryptFrame(
                key = recvKey,
                frame = frame,
                expectedRouteId = keys.routeId,
                expectedDirection = recvDir,
                expectedEpoch = epoch,
                lastAcceptedSeqNo = lastAcceptedSeqNo
            )
            lastAcceptedSeqNo = out.header.seqNo
            return out
        }

        @Synchronized
        fun close() {
            closed = true
            keys.c2nKey.fill(0)
            keys.n2cKey.fill(0)
            keys.confirmKey.fill(0)
        }
    }
}
