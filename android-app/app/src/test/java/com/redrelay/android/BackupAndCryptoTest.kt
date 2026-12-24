package com.redrelay.android

import com.redrelay.android.core.RedRelayConfig
import org.bouncycastle.crypto.generators.SCrypt
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class BackupAndCryptoTest {

    @Test
    fun rrb3AesGcmHeaderAndAadTamperProtectionWorks() {
        val rng = SecureRandom()
        val cfg = RedRelayConfig(backupKeyId = "bk_v1", backupKey = "super_secret_32_byte_backup_key_123")
        val plain = "RRDB0001\n{\"0\":{\"k\":{\"type\":\"string\",\"str\":\"hello\"}}}".toByteArray(Charsets.UTF_8)

        val salt = ByteArray(16).also { rng.nextBytes(it) }
        val iv = ByteArray(12).also { rng.nextBytes(it) }
        val keyIdBytes = cfg.backupKeyId.toByteArray(Charsets.UTF_8)
        val metaJson = "{\"format\":\"rdb\",\"keyId\":\"bk_v1\"}".toByteArray(Charsets.UTF_8)

        val headerOut = ByteArrayOutputStream()
        headerOut.write("RRB3".toByteArray(Charsets.US_ASCII))
        headerOut.write(0x03)
        headerOut.write(keyIdBytes.size)
        headerOut.write(keyIdBytes)
        headerOut.write(salt)
        headerOut.write(iv)
        headerOut.write(ByteBuffer.allocate(2).order(ByteOrder.BIG_ENDIAN).putShort(metaJson.size.toShort()).array())
        headerOut.write(metaJson)
        val header = headerOut.toByteArray()

        val derivedKey = SCrypt.generate(cfg.backupKey.toByteArray(Charsets.UTF_8), salt, 16384, 8, 1, 32)
        val encCipher = Cipher.getInstance("AES/GCM/NoPadding")
        encCipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(derivedKey, "AES"), GCMParameterSpec(128, iv))
        encCipher.updateAAD(header)
        val cipherText = encCipher.doFinal(plain)

        // Valid decrypt succeeds
        val decCipher = Cipher.getInstance("AES/GCM/NoPadding")
        decCipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(derivedKey, "AES"), GCMParameterSpec(128, iv))
        decCipher.updateAAD(header)
        val recovered = decCipher.doFinal(cipherText)
        assertArrayEquals(plain, recovered)

        // Tampered header AAD must fail GCM tag verification
        val tamperedHeader = header.clone()
        tamperedHeader[tamperedHeader.lastIndex] = (tamperedHeader.last().toInt() xor 0x01).toByte()
        val badCipher = Cipher.getInstance("AES/GCM/NoPadding")
        badCipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(derivedKey, "AES"), GCMParameterSpec(128, iv))
        badCipher.updateAAD(tamperedHeader)
        var rejected = false
        try {
            badCipher.doFinal(cipherText)
        } catch (_: AEADBadTagException) {
            rejected = true
        }
        assertTrue("Tampered RRB3 AAD header must be rejected", rejected)
    }
}
