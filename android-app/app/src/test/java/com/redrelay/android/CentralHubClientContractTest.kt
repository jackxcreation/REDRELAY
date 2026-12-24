package com.redrelay.android

import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.SecretCipherEngine
import com.redrelay.android.network.CentralHubApiClient
import com.redrelay.android.network.HubApiException
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

class CentralHubClientContractTest {

    private val testKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val testEngine = object : SecretCipherEngine {
        override fun seal(plain: String): String {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, testKey) }
            val iv = c.iv
            val enc = c.doFinal(plain.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(1 + iv.size + enc.size)
            combined[0] = iv.size.toByte()
            System.arraycopy(iv, 0, combined, 1, iv.size)
            System.arraycopy(enc, 0, combined, 1 + iv.size, enc.size)
            return KeystoreSecretVault.SEALED_PREFIX + Base64.getEncoder().encodeToString(combined)
        }

        override fun unseal(sealedValue: String): String {
            val raw = Base64.getDecoder().decode(sealedValue.removePrefix(KeystoreSecretVault.SEALED_PREFIX).trim())
            val ivLen = raw[0].toInt() and 0xFF
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, testKey, GCMParameterSpec(128, raw.copyOfRange(1, 1 + ivLen)))
            }
            return String(c.doFinal(raw.copyOfRange(1 + ivLen, raw.size)), Charsets.UTF_8)
        }
    }

    private lateinit var tempDir: File
    private lateinit var server: HttpServer
    private lateinit var baseUrl: String
    private lateinit var client: CentralHubApiClient

    @Before
    fun setUp() {
        KeystoreSecretVault.setCipherEngineForTests(testEngine)
        tempDir = kotlin.io.path.createTempDirectory("rr_api_test_").toFile()
        val cfgMgr = ConfigManager.forTests(tempDir)
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.start()
        baseUrl = "http://127.0.0.1:${server.address.port}"
        client = CentralHubApiClient(cfgMgr, baseUrlOverride = baseUrl)
    }

    @After
    fun tearDown() {
        server.stop(0)
        KeystoreSecretVault.resetCipherEngineForTests()
        tempDir.deleteRecursively()
    }

    @Test
    fun csrfHeaderAndCookiePersistenceOnLoginAndClearOnLogoutWork() = runBlocking {
        var sawCsrfHeader = false
        server.createContext("/api/auth/login") { ex ->
            sawCsrfHeader = ex.requestHeaders.getFirst("X-Requested-With") == "RedRelayUI"
            val body = """{"ok":true,"user":{"id":"u1","username":"tester"}}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.responseHeaders.add("Set-Cookie", "rr_sid=secret_session_value; Path=/; HttpOnly")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/auth/logout") { ex ->
            ex.sendResponseHeaders(500, 0)
            ex.responseBody.close()
        }

        val res = client.login("tester", "password123")
        assertTrue(sawCsrfHeader)
        assertEquals(true, res["ok"])
        assertTrue(client.hasLocalSessionCookie())

        // Logout clears local cookies even if remote endpoint fails
        client.logout()
        assertFalse(client.hasLocalSessionCookie())
    }

    @Test
    fun html200CaptivePortalResponseRejectedInsteadOfFakeOk() = runBlocking {
        server.createContext("/api/nodes") { ex ->
            val html = "<html><body><h1>502 Bad Gateway</h1></body></html>".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/html")
            ex.sendResponseHeaders(200, html.size.toLong())
            ex.responseBody.use { it.write(html) }
        }

        var caught: HubApiException? = null
        try {
            client.getNodes()
        } catch (e: HubApiException) {
            caught = e
        }
        assertEquals("NON_JSON_RESPONSE", caught?.code)
    }

    @Test
    fun redirect302BlockedRatherThanFollowedSilently() = runBlocking {
        server.createContext("/api/nodes") { ex ->
            ex.responseHeaders.add("Location", "https://evil.example.com")
            ex.sendResponseHeaders(302, -1)
            ex.close()
        }

        var caught: HubApiException? = null
        try {
            client.getNodes()
        } catch (e: HubApiException) {
            caught = e
        }
        assertEquals(302, caught?.statusCode)
        assertEquals("UNEXPECTED_REDIRECT", caught?.code)
    }

    @Test
    fun unauthorized401OnProtectedEndpointTriggersSessionExpiryAndDoesNotFireOnLogin() = runBlocking {
        var unauthorizedCallbacks = 0
        client.onUnauthorized = { unauthorizedCallbacks++ }

        server.createContext("/api/auth/login") { ex ->
            val body = """{"ok":false,"error":"Invalid credentials"}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(401, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/nodes") { ex ->
            val body = """{"ok":false,"error":"Session expired"}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(401, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        var loginErr: HubApiException? = null
        try {
            client.login("tester", "wrong_pass")
        } catch (e: HubApiException) {
            loginErr = e
        }
        assertEquals(401, loginErr?.statusCode)
        assertEquals("Bad login attempt must not trigger global expiry callback", 0, unauthorizedCallbacks)

        var nodesErr: HubApiException? = null
        try {
            client.getNodes()
        } catch (e: HubApiException) {
            nodesErr = e
        }
        assertEquals(401, nodesErr?.statusCode)
        assertEquals("Protected 401 must trigger session expiry recovery", 1, unauthorizedCallbacks)
    }

    @Test
    fun fixedParityPayloadsMatchWebBackendContracts() = runBlocking {
        var compareBody = ""
        var snippetBody = ""
        var replyBody = ""
        var byoBody = ""

        server.createContext("/api/fleet/compare") { ex ->
            compareBody = ex.requestBody.reader().readText()
            val body = """{"ok":true,"rows":[]}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/cli/snippets") { ex ->
            snippetBody = ex.requestBody.reader().readText()
            val body = """{"ok":true,"saved":[]}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/support/tickets/tkt_1/reply") { ex ->
            replyBody = ex.requestBody.reader().readText()
            val body = """{"ok":true}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/storage/byo-mongo") { ex ->
            byoBody = ex.requestBody.reader().readText()
            val body = """{"ok":true,"storage":{"connected":true,"hint":"cluster0"}}""".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        client.fleetCompare("nd_a", "nd_b")
        assertTrue(compareBody.contains("\"leftNodeId\":\"nd_a\""))
        assertTrue(compareBody.contains("\"rightNodeId\":\"nd_b\""))

        client.saveCliSnippet("Warmup", 2, "PING\nINFO", mode = "pipeline", atomic = true)
        assertTrue(snippetBody.contains("\"code\":\"PING\\nINFO\""))
        assertTrue(snippetBody.contains("\"atomic\":true"))

        client.replySupportTicket("tkt_1", "Hello from Android")
        assertTrue(replyBody.contains("\"text\":\"Hello from Android\""))
        assertFalse(replyBody.contains("\"message\":"))

        client.saveByoMongo("mongodb+srv://u:p@cluster0.mongodb.net/rr", useForSnapshots = true, useForBridge = false)
        assertTrue(byoBody.contains("\"useForSnapshots\":true"))
        assertTrue(byoBody.contains("\"useForBridge\":false"))
    }

    @Test
    fun webViewCookieBridgeExportsAndImportsRrSidStrictlyForHubHost() {
        val imported = client.importWebViewCookieHeader("other=skip; rr_sid=oauth_session_token_123; theme=dark")
        assertTrue(imported)
        assertTrue(client.hasLocalSessionCookie())

        val headers = client.exportSessionHeadersForWebView()
        assertEquals(1, headers.size)
        assertTrue(headers.first().startsWith("rr_sid=oauth_session_token_123; Path=/"))
        assertTrue(headers.first().contains("HttpOnly"))
    }
}
