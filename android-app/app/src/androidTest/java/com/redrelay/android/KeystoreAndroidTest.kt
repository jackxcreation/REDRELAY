package com.redrelay.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.SecretVaultException
import com.redrelay.android.core.VaultFailureReason
import com.redrelay.android.network.PersistentHubCookieJar
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class KeystoreAndroidTest {

    private lateinit var testDir: File

    @Before
    fun setUp() {
        KeystoreSecretVault.resetCipherEngineForTests()
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        testDir = File(ctx.filesDir, "rr_instr_test_${System.nanoTime()}").apply { mkdirs() }
    }

    @After
    fun tearDown() {
        testDir.deleteRecursively()
    }

    @Test
    fun androidKeyStoreSealsAndUnsealsConfigAndCookiesOnRealDevice() {
        val cfgMgr = ConfigManager.forTests(testDir)
        val cfg = cfgMgr.load()
        cfg.nodeSecret = "device_keystore_node_secret"
        cfgMgr.save(cfg)

        val diskText = cfgMgr.configFile.readText(Charsets.UTF_8)
        assertFalse(diskText.contains("device_keystore_node_secret"))
        assertTrue(diskText.contains("KS1:"))

        val reloaded = cfgMgr.load()
        assertEquals("device_keystore_node_secret", reloaded.nodeSecret)

        val cookieFile = File(testDir, "hub_session.dat")
        val jar = PersistentHubCookieJar(cookieFile)
        val url = "https://redrelay.onrender.com/".toHttpUrl()
        val cookie = Cookie.Builder()
            .name("rr_sid")
            .value("instr_cookie_value")
            .domain("redrelay.onrender.com")
            .path("/")
            .expiresAt(System.currentTimeMillis() + 600_000L)
            .secure()
            .httpOnly()
            .build()
        jar.saveFromResponse(url, mutableListOf(cookie))
        assertTrue(KeystoreSecretVault.isSealed(cookieFile.readText(Charsets.UTF_8)))
        assertEquals("instr_cookie_value", PersistentHubCookieJar(cookieFile).loadForRequest(url).firstOrNull()?.value)
        jar.clearAll()
        assertFalse(cookieFile.exists())
    }

    @Test
    fun corruptedSealedPayloadThrowsOnRealAndroidKeyStore() {
        val sealed = KeystoreSecretVault.seal("sensitive_val")!!
        val corrupted = sealed.dropLast(4) + "AAAA"
        var thrown: SecretVaultException? = null
        try {
            KeystoreSecretVault.unseal(corrupted)
        } catch (e: SecretVaultException) {
            thrown = e
        }
        assertNotNull(thrown)
        assertEquals(VaultFailureReason.CORRUPT_CIPHERTEXT, thrown?.reason)
    }
}
