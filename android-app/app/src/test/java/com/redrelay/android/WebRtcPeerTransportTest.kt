package com.redrelay.android

import com.redrelay.android.mesh.WebRtcChunkCodec
import com.redrelay.android.mesh.WebRtcPeerTransport
import com.redrelay.android.security.MeshCrypto
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest

class WebRtcPeerTransportTest {

    @Test
    fun `WebRtcChunkCodec splits frames over 14KB and reassembles out of order`() {
        val small = "hello-rrm1".toByteArray()
        val smallPkts = WebRtcChunkCodec.encode(small)
        assertEquals(1, smallPkts.size)
        assertEquals(WebRtcChunkCodec.MARKER_SINGLE, smallPkts[0][0])
        assertArrayEquals(small, WebRtcChunkCodec.Reassembler().push(smallPkts[0]))

        val large = ByteArray(70_000) { (it * 31).toByte() }
        val pkts = WebRtcChunkCodec.encode(large, msgIdOverride = 77)
        assertTrue(pkts.size >= 5)
        assertTrue(pkts.all { it.size <= WebRtcChunkCodec.MAX_SCTP_MESSAGE_BYTES })

        val reassembler = WebRtcChunkCodec.Reassembler()
        var result: ByteArray? = null
        for (pkt in pkts.reversed()) {
            val out = reassembler.push(pkt)
            if (out != null) result = out
        }
        assertArrayEquals(large, result)
    }

    @Test
    fun `verifyOfferSecurity approves valid Hub-signed DTLS envelope and rejects mismatch or tamper`() {
        val hubKp = MeshCrypto.generateEd25519KeyPair()
        val realFp = List(32) { "aa" }.joinToString(":")
        val fakeFp = List(32) { "bb" }.joinToString(":")
        val sdp = "v=0\r\na=fingerprint:sha-256 ${realFp.uppercase()}\r\n"
        val sdpSha256 = MeshCrypto.bytesToHex(MessageDigest.getInstance("SHA-256").digest(sdp.toByteArray(Charsets.UTF_8)))
        val now = System.currentTimeMillis() / 1000L

        val envelope = mapOf<String, Any?>(
            "type" to "webrtc_offer",
            "sessionId" to "ms_rtc_1",
            "routeId" to "00112233445566778899aabbccddeeff",
            "from" to "client",
            "dtlsFingerprint" to realFp,
            "sdpSha256" to sdpSha256,
            "iat" to now,
            "exp" to now + 15L
        )
        val signer = org.bouncycastle.crypto.signers.Ed25519Signer()
        signer.init(true, org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters(hubKp.privateKey, 0))
        val bytes = (MeshCrypto.WEBRTC_SIGNAL_DOMAIN_PREFIX + MeshCrypto.canonicalJson(envelope)).toByteArray(Charsets.UTF_8)
        signer.update(bytes, 0, bytes.size)
        val sig = MeshCrypto.base64UrlEncodeNoPad(signer.generateSignature())

        val ok = WebRtcPeerTransport.verifyOfferSecurity(sdp, realFp, envelope, sig, hubKp.publicKeyHex, "ms_rtc_1")
        assertTrue("Expected valid envelope to pass: ${ok.error}", ok.ok)

        val mismatch = WebRtcPeerTransport.verifyOfferSecurity(sdp, fakeFp, envelope, sig, hubKp.publicKeyHex, "ms_rtc_1")
        assertFalse(mismatch.ok)
        assertEquals("MITM_DTLS_MISMATCH", mismatch.code)

        val tamperedSdp = sdp + "a=candidate:evil\r\n"
        val tampered = WebRtcPeerTransport.verifyOfferSecurity(tamperedSdp, realFp, envelope, sig, hubKp.publicKeyHex, "ms_rtc_1")
        assertFalse(tampered.ok)
        assertEquals("MITM_SDP_TAMPERED", tampered.code)
    }
}
