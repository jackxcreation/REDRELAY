package com.redrelay.android

import com.redrelay.android.security.MeshCrypto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MeshCryptoTest {

    // Exact golden test vectors emitted by Node.js central-hub/src/mesh-crypto.js
    private val cPrivHex = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
    private val nPrivHex = "2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40"
    private val cPubHex = "07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c"
    private val nPubHex = "5869aff450549732cbaaed5e5df9b30a6da31cb0e5742bad5ad4a1a768f1a67b"
    private val ssHex = "a84dc7c3c8f058b1b2dc4cd1e9b5dc0a7987f88b6a9564cde3391fc421159e77"
    private val c2nKeyHex = "64c5e27c0d84a231da146194e654a1a0ba86093404f626bc716005ab7412e384"
    private val n2cKeyHex = "0ae10e2d46a26f96687ed176e6b908d749ee72b40a0f1a73cc7669a1dc916554"
    private val confirmKeyHex = "e0eefff39c48395f822083a6c307c4185f3af2990c351af232610688ac9ed3d3"
    private val hubPubHex = "0b47823e71095dd59be78ac271c576ef389f87b64561ab07cf9a4ebcd02d2041"
    private val grantSig = "ZJqNb2-7aLSD-8wAZn6k-EGtLOoYsot-8GU21LX75YZq1vnDA3xStUkpx7wN8fIhtSsJSOYFvtJwCm2XYbT9Aw"
    private val confirmTag = "49e166cf96dba195771c3214ec00a6de15f0a1ae589b9a0319f4f87dc009f43f"
    private val routeId = "00112233445566778899aabbccddeeff"
    private val sessionId = "ms_vector_test_01"
    private val nodeFrameHex =
        "52524d31010100112233445566778899aabbccddeeff010000010000000000000001" +
            "f97be5763c4f21d6c0d19f1beb3b40f8dad41b8c5757353b6f07099c030e64d62a7a217a" +
            "f65e3f4a43a12e01df05ba0ec7d2ec60105f0f1a663bdd8b91e18636215f242751fcd7b5" +
            "fdff4db7dc32419b0c1a0d9217965360396ceccc455fd6506890afbdd0513b95e71277e3" +
            "b8af3c1a5949891a3098ae43b8651dfa7caa7a88f99b828588c08744e3cf2d3d0a354da4" +
            "5bbc4834567385059b980067f15c44eee33a10818b0c5a2ed49bbab26370518defb285fa" +
            "fbb9b7ae3429a8932e73dfe93a9d111df3b50d6d85289659e34afbc138ea830645b08e56" +
            "2aa95c0a268becf0570614d1346e30b4d208c35b023d0594e5974f0b80a4aa06625d6673" +
            "317f5ea951eafa3aa46bf8407069b4d957cc3c87"

    @Test
    fun `matches NodeJS mesh-crypto X25519 HKDF Ed25519 and AES-256-GCM test vectors byte-for-byte`() {
        val cPriv = MeshCrypto.hexToBytes(cPrivHex)
        val nPriv = MeshCrypto.hexToBytes(nPrivHex)
        val cPub = MeshCrypto.x25519PublicKeyFromPrivate(cPriv)
        val nPub = MeshCrypto.x25519PublicKeyFromPrivate(nPriv)

        assertEquals(cPubHex, MeshCrypto.bytesToHex(cPub))
        assertEquals(nPubHex, MeshCrypto.bytesToHex(nPub))

        val ss1 = MeshCrypto.computeX25519SharedSecret(cPriv, nPub)
        val ss2 = MeshCrypto.computeX25519SharedSecret(nPriv, cPub)
        assertEquals(ssHex, MeshCrypto.bytesToHex(ss1))
        assertEquals(ssHex, MeshCrypto.bytesToHex(ss2))

        val keys = MeshCrypto.deriveSessionKeys(ss1, routeId, sessionId)
        assertEquals(c2nKeyHex, MeshCrypto.bytesToHex(keys.c2nKey))
        assertEquals(n2cKeyHex, MeshCrypto.bytesToHex(keys.n2cKey))
        assertEquals(confirmKeyHex, MeshCrypto.bytesToHex(keys.confirmKey))

        val tag = MeshCrypto.computeHandshakeConfirmTag(
            keys.confirmKey, routeId, sessionId, cPubHex, nPubHex, "node"
        )
        assertEquals(confirmTag, tag)

        val grant = mapOf<String, Any?>(
            "iss" to "redrelay-hub",
            "aud" to "redrelay-mesh",
            "jti" to "mg_vec_01",
            "sessionId" to sessionId,
            "routeId" to routeId,
            "clientEphemeralPubKey" to cPubHex,
            "targetNodePubKey" to nPubHex,
            "db" to 2,
            "allowedDbs" to listOf(0, 2),
            "permissions" to "readwrite",
            "keyPrefix" to "app:",
            "rateLimitPerMin" to 1200,
            "relayId" to "rly_odisha_1",
            "relayPolicy" to "auto",
            "epoch" to 1,
            "iat" to 1700000000L,
            "exp" to 1700000030L
        )
        val gv = MeshCrypto.verifyRelaySessionGrant(
            grant = grant,
            signatureB64Url = grantSig,
            hubPublicKeyInput = hubPubHex,
            expectedRouteId = routeId,
            expectedClientPubKeyHex = cPubHex,
            expectedNodePubKeyHex = nPubHex,
            nowSec = 1700000010L
        )
        assertTrue("Expected Node.js Ed25519 signature to verify in Kotlin: ${gv.error}", gv.ok)

        // Decrypt exact Node.js encrypted frame
        val dec = MeshCrypto.decryptFrame(
            key = keys.c2nKey,
            frame = MeshCrypto.hexToBytes(nodeFrameHex),
            expectedRouteId = routeId,
            expectedDirection = MeshCrypto.DIR_C2N,
            expectedEpoch = 1,
            lastAcceptedSeqNo = 0L
        )
        assertEquals("""{"cmd":["SET","vector:k","hello_mesh"]}""", String(dec.plaintext, Charsets.UTF_8))

        // Re-encrypt deterministically in Kotlin -> byte-for-byte identical ciphertext & tag!
        val ktFrame = MeshCrypto.encryptFrame(
            key = keys.c2nKey,
            routeId = routeId,
            direction = MeshCrypto.DIR_C2N,
            epoch = 1,
            seqNo = 1L,
            plaintext = """{"cmd":["SET","vector:k","hello_mesh"]}""".toByteArray(Charsets.UTF_8),
            flags = MeshCrypto.FLAG_DATA,
            deterministicZeroPad = true
        )
        assertEquals(nodeFrameHex, MeshCrypto.bytesToHex(ktFrame))
    }

    @Test
    fun `rejects bit-flipped ciphertext, MITM key swap, and replayed seqNo`() {
        val c = MeshCrypto.generateX25519KeyPair()
        val n = MeshCrypto.generateX25519KeyPair()
        val ss = MeshCrypto.computeX25519SharedSecret(c.privateKey, n.publicKey)
        val rid = MeshCrypto.generateRouteId()
        val client = MeshCrypto.MeshSession("client", rid, "s_t", ss)
        val node = MeshCrypto.MeshSession("node", rid, "s_t", ss)

        val f1 = client.encrypt("hello-1".toByteArray())
        val f2 = client.encrypt("hello-2".toByteArray())

        assertEquals("hello-1", String(node.decrypt(f1).plaintext))

        // Replay rejected
        val replayFailed = runCatching { node.decrypt(f1) }.exceptionOrNull()
        assertTrue(replayFailed is MeshCrypto.MeshCryptoException)
        assertEquals("REPLAY_DETECTED", (replayFailed as MeshCrypto.MeshCryptoException).code)

        // 1-bit flip rejected with GCM_AUTH_FAIL
        val flipped = f2.copyOf()
        flipped[flipped.size - 1] = (flipped[flipped.size - 1].toInt() xor 0x01).toByte()
        val gcmFailed = runCatching { node.decrypt(flipped) }.exceptionOrNull()
        assertTrue(gcmFailed is MeshCrypto.MeshCryptoException)
        assertEquals("GCM_AUTH_FAIL", (gcmFailed as MeshCrypto.MeshCryptoException).code)

        // Valid f2 still accepted after failed tampered frame
        assertEquals("hello-2", String(node.decrypt(f2).plaintext))

        // MITM key swap rejected
        val hubKp = MeshCrypto.generateEd25519KeyPair()
        val now = System.currentTimeMillis() / 1000L
        val grant = mapOf<String, Any?>(
            "iss" to "redrelay-hub", "aud" to "redrelay-mesh", "jti" to "j1",
            "sessionId" to "s1", "routeId" to rid,
            "clientEphemeralPubKey" to c.publicKeyHex, "targetNodePubKey" to n.publicKeyHex,
            "db" to 0, "allowedDbs" to listOf(0), "permissions" to "readwrite", "keyPrefix" to "",
            "rateLimitPerMin" to 1000, "relayId" to "r1", "relayPolicy" to "auto", "epoch" to 1,
            "iat" to now, "exp" to now + 30L
        )
        val sig = MeshCrypto.signRelaySessionGrant(grant, hubKp.privateKey)
        val attacker = MeshCrypto.generateX25519KeyPair()
        val mitm = MeshCrypto.verifyRelaySessionGrant(
            grant, sig, hubKp.publicKeyHex,
            expectedRouteId = rid,
            expectedClientPubKeyHex = attacker.publicKeyHex,
            expectedNodePubKeyHex = n.publicKeyHex,
            nowSec = now
        )
        assertFalse(mitm.ok)
        assertEquals("MITM_CLIENT_KEY_SWAP", mitm.code)
    }
}
