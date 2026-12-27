package com.redrelay.android

import com.redrelay.android.core.DeviceFingerprint
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest

class DeviceFingerprintTest {

    private fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    @Test
    fun `computes deterministic 64-char lowercase hex SHA-256`() {
        val raw = DeviceFingerprint.buildRawId("9774d56d682e549c", "Google", "Pixel 8")
        val fp1 = DeviceFingerprint.computeFingerprint(raw)
        val fp2 = DeviceFingerprint.computeFingerprint(raw)

        val expected = sha256Hex("redrelay-fp-v1:android:9774d56d682e549c:google:pixel 8")
        assertEquals(expected, fp1)
        assertEquals(fp1, fp2)
        assertTrue(Regex("^[a-f0-9]{64}$").matches(fp1))
        assertFalse(fp1.contains("9774d56d682e549c"))
    }

    @Test
    fun `different devices produce different fingerprints`() {
        val a = DeviceFingerprint.computeFingerprint(
            DeviceFingerprint.buildRawId("id-alpha", "Samsung", "S24")
        )
        val b = DeviceFingerprint.computeFingerprint(
            DeviceFingerprint.buildRawId("id-beta", "Samsung", "S24")
        )
        assertNotEquals(a, b)
    }

    @Test
    fun `normalizes missing manufacturer model and android id cleanly`() {
        val raw = DeviceFingerprint.buildRawId(null, "  ", "")
        assertEquals("unknown:unknown:unknown", raw)
        val fp = DeviceFingerprint.computeFingerprint(raw)
        assertTrue(Regex("^[a-f0-9]{64}$").matches(fp))
    }
}
