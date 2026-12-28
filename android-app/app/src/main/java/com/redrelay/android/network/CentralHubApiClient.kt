package com.redrelay.android.network

import com.google.gson.Gson
import com.google.gson.GsonBuilder
import com.google.gson.JsonSyntaxException
import com.google.gson.reflect.TypeToken
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.SecretVaultException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Dispatcher
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.File
import java.net.URLEncoder
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.TimeUnit

class HubApiException(
    message: String,
    val statusCode: Int = 500,
    val code: String? = null
) : RuntimeException(message)

/**
 * Fail-closed Keystore-sealed CookieJar for Central Hub HttpOnly session (`rr_sid`) cookies.
 * Never persists unsealed plaintext cookies on Keystore failure and preserves previous valid files.
 */
internal class PersistentHubCookieJar(private val storeFile: File) : CookieJar {
    private val gson = Gson()
    private val lock = Any()

    @Volatile
    var lastStorageError: String? = null
        private set

    private data class StoredCookie(
        val name: String,
        val value: String,
        val domain: String,
        val path: String,
        val expiresAt: Long,
        val secure: Boolean,
        val httpOnly: Boolean,
        // Nullable: Gson does not apply Kotlin defaults for fields missing
        // in old JSON, so null (legacy cookie) is treated as host-only.
        val hostOnly: Boolean? = null
    )

    private var cache: MutableList<StoredCookie> = loadFromDisk()

    private fun loadFromDisk(): MutableList<StoredCookie> {
        if (!storeFile.exists()) return mutableListOf()
        val raw = try {
            storeFile.readText(Charsets.UTF_8).trim()
        } catch (t: Exception) {
            lastStorageError = "Failed to read stored session cookie vault."
            return mutableListOf()
        }
        if (raw.isEmpty()) return mutableListOf()
        val type = object : TypeToken<MutableList<StoredCookie>>() {}.type
        if (!KeystoreSecretVault.isSealed(raw)) {
            // Legacy unsealed session file: attempt safe migration only if Keystore works cleanly
            val parsed = try {
                gson.fromJson<MutableList<StoredCookie>>(raw, type)
            } catch (_: Exception) {
                lastStorageError = "Stored session file is unsealed and corrupted; preserved on disk."
                return mutableListOf()
            } ?: return mutableListOf()
            return try {
                val json = gson.toJson(parsed)
                val sealed = KeystoreSecretVault.seal(json)
                    ?: throw SecretVaultException(
                        com.redrelay.android.core.VaultFailureReason.CIPHER_FAILURE,
                        "Failed to seal legacy session cookies."
                    )
                if (!KeystoreSecretVault.isSealed(sealed)) {
                    throw SecretVaultException(
                        com.redrelay.android.core.VaultFailureReason.CIPHER_FAILURE,
                        "Session seal verification failed."
                    )
                }
                writeSealedAtomic(sealed)
                lastStorageError = null
                parsed
            } catch (e: SecretVaultException) {
                lastStorageError = e.message
                mutableListOf()
            }
        }
        return try {
            val json = KeystoreSecretVault.unseal(raw) ?: return mutableListOf()
            val parsed = gson.fromJson<MutableList<StoredCookie>>(json, type) ?: mutableListOf()
            lastStorageError = null
            parsed
        } catch (e: SecretVaultException) {
            lastStorageError = e.message
            mutableListOf()
        } catch (_: Exception) {
            lastStorageError = "Decrypted session store is corrupted."
            mutableListOf()
        }
    }

    private fun writeSealedAtomic(sealedPayload: String) {
        storeFile.parentFile?.mkdirs()
        val tmp = File(storeFile.parentFile, "${storeFile.name}.tmp.${System.nanoTime()}")
        try {
            tmp.writeText(sealedPayload, Charsets.UTF_8)
            tmp.setReadable(false, false)
            tmp.setReadable(true, true)
            tmp.setWritable(false, false)
            tmp.setWritable(true, true)
            try {
                Files.move(
                    tmp.toPath(),
                    storeFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Exception) {
                Files.move(
                    tmp.toPath(),
                    storeFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING
                )
            }
        } finally {
            if (tmp.exists()) tmp.delete()
        }
    }

    @Throws(SecretVaultException::class)
    internal fun persistNowStrict() = synchronized(lock) {
        val now = System.currentTimeMillis()
        val alive = cache.filter { it.expiresAt > now }
        if (alive.isEmpty()) {
            if (storeFile.exists()) storeFile.delete()
            lastStorageError = null
            return@synchronized
        }
        val json = gson.toJson(alive)
        val sealed = KeystoreSecretVault.seal(json)
            ?: throw SecretVaultException(
                com.redrelay.android.core.VaultFailureReason.CIPHER_FAILURE,
                "Failed to seal session cookies."
            )
        if (!KeystoreSecretVault.isSealed(sealed)) {
            throw SecretVaultException(
                com.redrelay.android.core.VaultFailureReason.CIPHER_FAILURE,
                "Refused unsealed cookie persistence."
            )
        }
        writeSealedAtomic(sealed)
        lastStorageError = null
    }

    private fun persistSafe() {
        try {
            persistNowStrict()
        } catch (e: SecretVaultException) {
            // Fail closed: keep previous valid sealed file untouched, never write plaintext
            lastStorageError = e.message
        } catch (_: Exception) {
            lastStorageError = "Failed to write sealed session store."
        }
    }

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = synchronized(lock) {
        val now = System.currentTimeMillis()
        for (c in cookies) {
            cache.removeAll { it.name == c.name && it.domain == c.domain && it.path == c.path }
            if (c.value.isNotEmpty() && c.expiresAt > now) {
                cache.add(
                    StoredCookie(
                        name = c.name,
                        value = c.value,
                        domain = c.domain,
                        path = c.path,
                        expiresAt = c.expiresAt,
                        secure = c.secure,
                        httpOnly = c.httpOnly,
                        hostOnly = c.hostOnly
                    )
                )
            }
        }
        // Bound the jar: a misbehaving hub cannot grow it without limit.
        while (cache.size > 50) cache.removeAt(0)
        persistSafe()
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(lock) {
        val now = System.currentTimeMillis()
        val removed = cache.removeAll { it.expiresAt <= now }
        if (removed) persistSafe()
        val host = url.host
        val path = url.encodedPath
        cache.filter { sc ->
            // Host-only cookies (the hub session) must never leak to
            // subdomains of a custom hub host.
            (if (sc.hostOnly != false) host == sc.domain
             else host == sc.domain || host.endsWith(".${sc.domain}")) &&
                path.startsWith(sc.path) &&
                (!sc.secure || url.isHttps)
        }.map { sc ->
            Cookie.Builder()
                .name(sc.name)
                .value(sc.value)
                .apply { if (sc.hostOnly != false) hostOnlyDomain(sc.domain) else domain(sc.domain) }
                .path(sc.path)
                .expiresAt(sc.expiresAt)
                .apply { if (sc.secure) secure(); if (sc.httpOnly) httpOnly() }
                .build()
        }.toMutableList()
    }

    fun hasAliveCookies(): Boolean = synchronized(lock) {
        val now = System.currentTimeMillis()
        cache.any { it.expiresAt > now }
    }

    /**
     * Emits RFC Set-Cookie lines strictly for the configured Central Hub origin so
     * WebView fallback / GitHub OAuth views share the authenticated rr_sid session
     * without duplicating secrets into unsealed disk files.
     */
    fun exportSetCookieHeadersForUrl(rawUrl: String): List<String> = synchronized(lock) {
        val parsed = rawUrl.toHttpUrlOrNull() ?: return@synchronized emptyList()
        val now = System.currentTimeMillis()
        val host = parsed.host
        cache.filter { sc ->
            sc.expiresAt > now &&
                (!sc.secure || parsed.isHttps) &&
                (if (sc.hostOnly != false) host == sc.domain else host == sc.domain || host.endsWith(".${sc.domain}"))
        }.map { sc ->
            buildString {
                append(sc.name).append('=').append(sc.value)
                append("; Path=").append(sc.path)
                if (sc.secure) append("; Secure")
                if (sc.httpOnly) append("; HttpOnly")
                append("; SameSite=Lax")
            }
        }
    }

    /**
     * Imports WebView CookieManager session cookies (after GitHub OAuth or Web Console login)
     * strictly for the Central Hub host and seals them fail-closed into AndroidKeyStore.
     */
    fun importRawCookieHeaderForUrl(rawUrl: String, cookieHeader: String?): Boolean = synchronized(lock) {
        if (cookieHeader.isNullOrBlank()) return@synchronized false
        val parsed = rawUrl.toHttpUrlOrNull() ?: return@synchronized false
        val expires = System.currentTimeMillis() + 7L * 24 * 3600 * 1000
        var imported = false
        cookieHeader.split(';').forEach { part ->
            val trimmed = part.trim()
            val eq = trimmed.indexOf('=')
            if (eq > 0) {
                val name = trimmed.substring(0, eq).trim()
                val value = trimmed.substring(eq + 1).trim()
                if (name == "rr_sid" && value.isNotEmpty()) {
                    cache.removeAll { it.name == name && it.domain == parsed.host }
                    cache.add(
                        StoredCookie(
                            name = name,
                            value = value,
                            domain = parsed.host,
                            path = "/",
                            expiresAt = expires,
                            secure = parsed.isHttps,
                            httpOnly = true,
                            hostOnly = true
                        )
                    )
                    imported = true
                }
            }
        }
        if (imported) persistSafe()
        imported
    }

    fun clearAll() = synchronized(lock) {
        cache.clear()
        if (storeFile.exists()) storeFile.delete()
        lastStorageError = null
    }
}

/**
 * Full REST client covering every discovered Central Hub endpoint in central-hub/src/server.js
 * and all orchestrators. Preserves exact CSRF (`X-Requested-With: RedRelayUI`) and session contracts.
 */
class CentralHubApiClient internal constructor(
    private val configManager: ConfigManager,
    httpClientOverride: OkHttpClient? = null,
    private val baseUrlOverride: String? = null
) {

    constructor(configManager: ConfigManager) : this(configManager, null, null)

    private val gson = Gson()
    // Only for contract bodies where an explicit JSON null is meaningful
    // (e.g. assign nodeId=null = unassign); default Gson drops null map values.
    private val gsonWithNulls = GsonBuilder().serializeNulls().create()
    internal val cookieJar = PersistentHubCookieJar(File(configManager.appDir, "hub_session.dat"))

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    @Volatile
    var onCookieStorageError: ((String) -> Unit)? = null

    private val http: OkHttpClient = httpClientOverride ?: OkHttpClient.Builder()
        .dispatcher(
            Dispatcher().apply {
                maxRequests = 64
                maxRequestsPerHost = 24
            }
        )
        .cookieJar(cookieJar)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(true)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .callTimeout(20, TimeUnit.SECONDS)
        .build()

    private val longTimeoutHttp: OkHttpClient by lazy {
        http.newBuilder()
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .callTimeout(75, TimeUnit.SECONDS)
            .build()
    }

    private val wsHttp: OkHttpClient by lazy {
        http.newBuilder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    }

    private fun baseUrl(): String = baseUrlOverride?.trimEnd('/') ?: ConfigManager.validateHubUrl(configManager.loadCached().hubUrl)
    private fun enc(v: String): String = URLEncoder.encode(v, "UTF-8")

    fun currentBaseUrl(): String = baseUrl()
    fun lastCookieStorageError(): String? = cookieJar.lastStorageError
    fun hasLocalSessionCookie(): Boolean = cookieJar.hasAliveCookies()
    fun clearLocalSession() = cookieJar.clearAll()
    fun exportSessionHeadersForWebView(): List<String> = cookieJar.exportSetCookieHeadersForUrl(baseUrl())
    fun importWebViewCookieHeader(rawCookieHeader: String?): Boolean = cookieJar.importRawCookieHeaderForUrl(baseUrl(), rawCookieHeader)
    fun openWebSocket(request: Request, listener: WebSocketListener): WebSocket = wsHttp.newWebSocket(request, listener)

    private suspend fun request(
        method: String,
        path: String,
        body: Any? = null,
        includeNulls: Boolean = false,
        allowOkFalse: Boolean = false,
        longTimeout: Boolean = false,
        extraHeaders: Map<String, String> = emptyMap()
    ): Map<String, Any?> = withContext(Dispatchers.IO) {
        val url = "${baseUrl()}$path"
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("X-Requested-With", "RedRelayUI")
        for ((hk, hv) in extraHeaders) {
            if (hv.isNotBlank()) builder.header(hk, hv)
        }
        if (path.startsWith("/api/auth/") || path.startsWith("/api/admin/")) builder.header("Cache-Control", "no-store")

        val jsonBody = if (body != null) (if (includeNulls) gsonWithNulls else gson).toJson(body) else if (method != "GET" && method != "HEAD") "{}" else null
        val reqBody = jsonBody?.let { it.toRequestBody("application/json".toMediaType()) }

        when (method.uppercase()) {
            "GET" -> builder.get()
            "POST" -> builder.post(reqBody!!)
            "PUT" -> builder.put(reqBody!!)
            "PATCH" -> builder.patch(reqBody!!)
            "DELETE" -> if (reqBody != null) builder.delete(reqBody) else builder.delete()
            else -> builder.method(method, reqBody)
        }

        (if (longTimeout) longTimeoutHttp else http).newCall(builder.build()).execute().use { resp ->
            cookieJar.lastStorageError?.let { err -> onCookieStorageError?.invoke(err) }
            if (resp.code in 300..399) {
                throw HubApiException(
                    "Central Hub returned unexpected redirect (HTTP ${resp.code}).",
                    resp.code,
                    "UNEXPECTED_REDIRECT"
                )
            }
            // Bounded read: a compromised/misbehaving hub must not OOM the
            // app with an unbounded JSON body. 8MB is far above any legit
            // hub response (uplink cap is 4MB).
            val raw = resp.body?.let { body ->
                val source = body.source()
                source.request(8L * 1024 * 1024 + 1)
                if (source.buffer.size > 8L * 1024 * 1024) {
                    throw HubApiException(
                        "Central Hub response exceeds 8MB safety cap.",
                        resp.code,
                        "RESPONSE_TOO_LARGE"
                    )
                }
                source.readUtf8()
            }.orEmpty()
            val contentType = resp.header("Content-Type").orEmpty().lowercase()
            val parsed: Map<String, Any?> = if (raw.isBlank() && resp.code == 204) {
                mapOf("ok" to true)
            } else {
                try {
                    if (contentType.contains("text/html") || raw.trimStart().startsWith("<")) {
                        throw JsonSyntaxException("HTML response instead of JSON")
                    }
                    HubFrameContract.parseJsonObject(gson, raw) ?: throw JsonSyntaxException("Empty or null JSON map")
                } catch (_: Exception) {
                    if (resp.isSuccessful) {
                        throw HubApiException(
                            "Central Hub returned non-JSON response (HTTP ${resp.code}).",
                            resp.code,
                            "NON_JSON_RESPONSE"
                        )
                    } else {
                        emptyMap()
                    }
                }
            }
            if (!resp.isSuccessful || (parsed["ok"] == false && !allowOkFalse)) {
                if (resp.code == 401 &&
                    path != "/api/auth/login" &&
                    path != "/api/auth/signup" &&
                    path != "/api/auth/me" &&
                    path != "/api/auth/forgot-password" &&
                    path != "/api/auth/reset-password" &&
                    path != "/api/auth/change-password" &&
                    path != "/api/auth/delete-account"
                ) {
                    clearLocalSession()
                    onUnauthorized?.invoke()
                }
                val msg = parsed["error"]?.toString()
                    ?: parsed["message"]?.toString()
                    ?: "Request failed (HTTP ${resp.code})"
                throw HubApiException(msg, resp.code, parsed["code"]?.toString())
            }
            parsed
        }
    }

    // --- Health, Status, Announcement & Preferences ---
    suspend fun getPublicHealth(): Map<String, Any?> = request("GET", "/health")
    suspend fun getPublicStatus(): Map<String, Any?> = request("GET", "/api/public/status")
    suspend fun getPublicAnnouncement(): Map<String, Any?> = request("GET", "/api/public/announcement")
    suspend fun getUserPreferences(): Map<String, Any?> = request("GET", "/api/user/preferences")
    suspend fun saveUserPreferences(patch: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/user/preferences", patch)
    suspend fun getAuthProviders(): Map<String, Any?> = request("GET", "/api/auth/providers")
    suspend fun getMe(): Map<String, Any?> = request("GET", "/api/auth/me")
    suspend fun checkUsername(username: String): Map<String, Any?> =
        request("GET", "/api/auth/check-username?username=${enc(username)}")

    suspend fun login(identifier: String, password: String, acceptedTerms: Boolean = true): Map<String, Any?> =
        request("POST", "/api/auth/login", mapOf("identifier" to identifier, "password" to password, "acceptedTerms" to acceptedTerms))

    suspend fun signup(username: String, email: String, password: String, acceptedTerms: Boolean = true): Map<String, Any?> =
        request("POST", "/api/auth/signup", mapOf("username" to username, "email" to email, "password" to password, "acceptedTerms" to acceptedTerms))

    suspend fun logout() {
        runCatching { request("POST", "/api/auth/logout") }
        clearLocalSession()
    }

    suspend fun forgotPassword(identifier: String): Map<String, Any?> =
        request("POST", "/api/auth/forgot-password", mapOf("identifier" to identifier))

    suspend fun resetPassword(identifier: String, code: String, newPassword: String): Map<String, Any?> =
        request("POST", "/api/auth/reset-password", mapOf("identifier" to identifier, "code" to code, "newPassword" to newPassword))

    suspend fun changePassword(currentPassword: String, newPassword: String): Map<String, Any?> =
        request("POST", "/api/auth/change-password", mapOf("currentPassword" to currentPassword, "newPassword" to newPassword))

    suspend fun getSessions(): Map<String, Any?> = request("GET", "/api/auth/sessions")
    suspend fun revokeSession(sessionId: String? = null, allOthers: Boolean = false): Map<String, Any?> =
        request("POST", "/api/auth/sessions/revoke", if (allOthers) mapOf("allOthers" to true) else mapOf("sessionId" to sessionId))

    suspend fun deleteAccount(confirmUsername: String, password: String): Map<String, Any?> {
        val res = request("POST", "/api/auth/delete-account", mapOf("confirmUsername" to confirmUsername, "password" to password))
        clearLocalSession()
        return res
    }

    // --- Founder Admin Vault (Zero secrets in APK; strictly RAM-only X-Vault-Token) ---
    suspend fun unlockAdminVault(vaultSecret: String, totpCode: String? = null, deviceLabel: String = "Android App"): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>("vaultSecret" to vaultSecret, "deviceLabel" to deviceLabel)
        if (!totpCode.isNullOrBlank()) body["totpCode"] = totpCode.trim()
        return request("POST", "/api/admin/vault/unlock", body)
    }

    suspend fun lockAdminVault(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/vault/lock", emptyMap<String, Any?>(), extraHeaders = vaultHeaders)

    suspend fun getAdminOverview(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/overview", extraHeaders = vaultHeaders)

    suspend fun adminPanicLock(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/panic", emptyMap<String, Any?>(), extraHeaders = vaultHeaders)

    suspend fun getAdminRuntimeConfig(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/runtime-config", extraHeaders = vaultHeaders)

    suspend fun updateAdminRuntimeConfig(key: String, value: Any?, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("PATCH", "/api/admin/runtime-config/$key", mapOf("value" to value), extraHeaders = vaultHeaders)

    suspend fun resetAdminRuntimeConfig(key: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/runtime-config/$key/reset", emptyMap<String, Any?>(), extraHeaders = vaultHeaders)

    suspend fun getAdminUsers(query: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/users?q=${enc(query)}", extraHeaders = vaultHeaders)

    suspend fun updateAdminUserQuotas(userId: String, patch: Map<String, Any?>, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("PATCH", "/api/admin/users/$userId/quotas", patch, extraHeaders = vaultHeaders)

    suspend fun suspendAdminUser(userId: String, suspended: Boolean, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/users/$userId/suspend", mapOf("suspended" to suspended), extraHeaders = vaultHeaders)

    suspend fun revokeAdminUserTokens(userId: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/users/$userId/revoke-all", emptyMap<String, Any?>(), extraHeaders = vaultHeaders)

    suspend fun getAdminFleet(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/fleet", extraHeaders = vaultHeaders)

    suspend fun adminKickSession(connId: String, ownerId: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/fleet/kick-session", mapOf("connId" to connId, "ownerId" to ownerId), extraHeaders = vaultHeaders)

    suspend fun adminDisconnectNode(nodeId: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/fleet/disconnect-node", mapOf("nodeId" to nodeId), extraHeaders = vaultHeaders)

    suspend fun updateAdminBroadcasts(body: Map<String, Any?>, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/broadcasts", body, extraHeaders = vaultHeaders)

    suspend fun getAdminAudit(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/audit", extraHeaders = vaultHeaders)

    // --- Zero-Trust Mesh Regional Relays (Admin Vault) ---
    suspend fun getAdminMeshRelays(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/mesh/relays", extraHeaders = vaultHeaders)

    suspend fun approveAdminMeshRelay(relayId: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/mesh/relays/${enc(relayId)}/approve", emptyMap<String, Any?>(), extraHeaders = vaultHeaders)

    suspend fun drainAdminMeshRelay(relayId: String, vaultHeaders: Map<String, String>, reason: String = "admin_force_drain"): Map<String, Any?> =
        request("POST", "/api/admin/mesh/relays/${enc(relayId)}/drain", mapOf("reason" to reason), extraHeaders = vaultHeaders)

    suspend fun quarantineAdminMeshRelay(relayId: String, vaultHeaders: Map<String, String>, reason: String = "admin_quarantine"): Map<String, Any?> =
        request("POST", "/api/admin/mesh/relays/${enc(relayId)}/quarantine", mapOf("reason" to reason), extraHeaders = vaultHeaders)

    suspend fun toggleAdminCommunityRelays(enabled: Boolean, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/mesh/community-toggle", mapOf("enabled" to enabled), extraHeaders = vaultHeaders)

    // --- Founder App Control (Runtime Mobile App Management) ---
    suspend fun getAdminAppControl(vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("GET", "/api/admin/app-control", extraHeaders = vaultHeaders)
    suspend fun updateAdminAppControlConfig(patch: Map<String, Any?>, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("PATCH", "/api/admin/app-control/config", patch, extraHeaders = vaultHeaders)
    suspend fun sendAdminAppDeviceAction(nodeId: String, action: String, deviceId: String? = null, enabled: Boolean? = null, vaultHeaders: Map<String, String>): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>("action" to action)
        if (!deviceId.isNullOrBlank()) b["deviceId"] = deviceId
        if (enabled != null) b["enabled"] = enabled
        return request("POST", "/api/admin/app-control/devices/${enc(nodeId)}/action", b, extraHeaders = vaultHeaders)
    }
    suspend fun broadcastAdminAppNotice(message: String, vaultHeaders: Map<String, String>): Map<String, Any?> =
        request("POST", "/api/admin/app-control/broadcast", mapOf("message" to message), extraHeaders = vaultHeaders)

    // --- Global Mesh Federation ---
    suspend fun getFederationStatus(): Map<String, Any?> =
        request("GET", "/api/federation/status")

    suspend fun joinFederation(
        vaultHeaders: Map<String, String>,
        directoryUrl: String? = null,
        regionCode: String? = null,
        relayEndpoint: String? = null
    ): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>()
        if (!directoryUrl.isNullOrBlank()) body["directoryUrl"] = directoryUrl.trim()
        if (!regionCode.isNullOrBlank()) body["regionCode"] = regionCode.trim()
        if (!relayEndpoint.isNullOrBlank()) body["relayEndpoint"] = relayEndpoint.trim()
        return request("POST", "/api/federation/join", body, extraHeaders = vaultHeaders)
    }

    suspend fun leaveFederation(vaultHeaders: Map<String, String>, directoryUrl: String? = null): Map<String, Any?> {
        val body = if (!directoryUrl.isNullOrBlank()) mapOf("directoryUrl" to directoryUrl.trim()) else emptyMap()
        return request("POST", "/api/federation/leave", body, extraHeaders = vaultHeaders)
    }

    // --- Pairing ---
    suspend fun getPairDetails(pairCode: String): Map<String, Any?> = request("GET", "/api/pair/details/${enc(pairCode)}")
    suspend fun approvePair(
        pairCode: String,
        nodeName: String? = null,
        redisPassword: String? = null,
        deviceFingerprint: String? = null
    ): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>(
            "pairCode" to pairCode,
            "nodeName" to nodeName,
            "redisPassword" to redisPassword
        )
        if (!deviceFingerprint.isNullOrBlank()) body["deviceFingerprint"] = deviceFingerprint.trim()
        return request("POST", "/api/pair/approve", body)
    }
    suspend fun deferPair(pairCode: String): Map<String, Any?> =
        request("POST", "/api/pair/defer", mapOf("pairCode" to pairCode))
    suspend fun rejectPair(pairCode: String): Map<String, Any?> =
        request("POST", "/api/pair/reject", mapOf("pairCode" to pairCode))

    // --- Overview & Fleet ---
    suspend fun getOverviewCommandCenter(nodeId: String? = null): Map<String, Any?> {
        val q = if (!nodeId.isNullOrBlank()) "?nodeId=${enc(nodeId)}&live=1" else "?live=1"
        return request("GET", "/api/overview/command-center$q")
    }
    suspend fun saveOverviewPrefs(patch: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/overview/prefs", patch)
    suspend fun exportOverviewReport(): Map<String, Any?> =
        request("GET", "/api/overview/export", longTimeout = true)
    suspend fun quickPing(nodeId: String, db: Int = 0): Map<String, Any?> =
        request("POST", "/api/overview/quick-ping", mapOf("nodeId" to nodeId, "db" to db))
    suspend fun quickKv(nodeId: String, db: Int, key: String, value: String? = null, op: String = "SET", ttl: Long? = null): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>("nodeId" to nodeId, "db" to db, "key" to key, "value" to value, "op" to op)
        if (ttl != null && ttl > 0) body["ttl"] = ttl
        return request("POST", "/api/overview/quick-kv", body)
    }
    suspend fun quickUri(nodeId: String, db: Int = 0, name: String = "mobile_app", role: String? = null, keyPrefix: String? = null): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>("nodeId" to nodeId, "db" to db, "name" to name)
        if (!role.isNullOrBlank()) body["role"] = role
        if (!keyPrefix.isNullOrBlank()) body["keyPrefix"] = keyPrefix
        return request("POST", "/api/overview/quick-uri", body)
    }
    suspend fun runDoctor(nodeId: String): Map<String, Any?> =
        request("POST", "/api/overview/doctor", mapOf("nodeId" to nodeId))

    suspend fun getNodes(): Map<String, Any?> = request("GET", "/api/nodes")
    suspend fun getFleetOverview(): Map<String, Any?> = request("GET", "/api/fleet/overview")
    suspend fun fleetPingAll(): Map<String, Any?> = request("POST", "/api/fleet/ping-all")
    suspend fun fleetSyncAll(): Map<String, Any?> = request("POST", "/api/fleet/sync-all")
    suspend fun fleetBgsaveAll(): Map<String, Any?> = request("POST", "/api/fleet/bgsave-all")
    suspend fun fleetBulkAction(
        nodeIds: List<String>,
        action: String,
        group: String? = null,
        tag: String? = null,
        override: String? = null
    ): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>("nodeIds" to nodeIds, "action" to action)
        if (group != null) b["group"] = group
        if (tag != null) b["tag"] = tag
        if (override != null) b["override"] = override
        return request("POST", "/api/fleet/bulk-action", b)
    }
    suspend fun exportFleetReport(): Map<String, Any?> = request("GET", "/api/fleet/export", longTimeout = true)
    suspend fun fleetNodeAction(nodeId: String, action: String, group: String? = null, tags: String? = null, maintenance: Boolean? = null): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>("action" to action)
        if (group != null) body["group"] = group
        if (tags != null) body["tags"] = tags
        if (maintenance != null) body["maintenance"] = maintenance
        return request("POST", "/api/nodes/${enc(nodeId)}/fleet", body)
    }
    suspend fun setFleetNodePower(nodeId: String, override: String): Map<String, Any?> =
        request("POST", "/api/fleet/nodes/${enc(nodeId)}/power", mapOf("override" to override))
    suspend fun renameNode(nodeId: String, nodeName: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/rename", mapOf("nodeName" to nodeName))
    suspend fun unlinkDeleteNode(nodeId: String): Map<String, Any?> =
        request("DELETE", "/api/nodes/${enc(nodeId)}")

    // --- Failover & Live Switch ---
    suspend fun getNodeFailover(nodeId: String): Map<String, Any?> = request("GET", "/api/nodes/${enc(nodeId)}/failover")
    suspend fun updateFailoverConfig(nodeId: String, body: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/failover/config", body)
    suspend fun syncNodeSnapshot(nodeId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/sync-snapshot")
    suspend fun getSwitchCandidates(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/switch-candidates")
    suspend fun seamlessTransfer(
        nodeId: String,
        targetNodeId: String,
        wipeSource: Boolean = false,
        transferData: Boolean = true,
        transferTokens: Boolean = true,
        transferDbMeta: Boolean = true,
        disconnectSource: Boolean = false
    ): Map<String, Any?> =
        request(
            "POST",
            "/api/nodes/${enc(nodeId)}/seamless-transfer",
            mapOf(
                "targetNodeId" to targetNodeId,
                "autoSelectTarget" to (targetNodeId == "auto"),
                "transferData" to transferData,
                "transferTokens" to transferTokens,
                "transferDbMeta" to transferDbMeta,
                "wipeSourceAfterSwitch" to wipeSource,
                "disconnectSourceAfterSwitch" to disconnectSource
            )
        )
    suspend fun failbackNode(nodeId: String, syncBackData: Boolean = true): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/failover/failback", mapOf("syncBackData" to syncBackData))

    // --- Remote Redis Studio (Browser + CLI + Admin + Pub/Sub) ---
    suspend fun nodeAdminOp(nodeId: String, op: String, payload: Map<String, Any?> = emptyMap()): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/admin", mapOf("op" to op, "payload" to payload))
    suspend fun browserScan(
        nodeId: String,
        db: Int,
        pattern: String,
        type: String = "all",
        cursor: String = "0",
        count: Int = 80,
        delimiter: String = ":",
        ttlFilter: String = "all",
        sortBy: String = "name"
    ): Map<String, Any?> =
        request(
            "POST",
            "/api/nodes/${enc(nodeId)}/browser/scan",
            mapOf(
                "db" to db, "pattern" to pattern, "type" to type,
                "cursor" to cursor, "count" to count,
                "delimiter" to delimiter, "ttlFilter" to ttlFilter, "sortBy" to sortBy
            )
        )
    suspend fun browserKeyMutate(nodeId: String, body: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/browser/key-mutate", body)
    suspend fun browserBulkTtl(nodeId: String, db: Int, keys: List<String>, ttl: Long): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/browser/bulk-ttl", mapOf("db" to db, "keys" to keys, "ttl" to ttl))
    suspend fun browserBulkCopy(nodeId: String, fromDb: Int, toDb: Int, keys: List<String>, prefixAdd: String = ""): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/browser/bulk-copy", mapOf("fromDb" to fromDb, "toDb" to toDb, "keys" to keys, "prefixAdd" to prefixAdd))
    suspend fun browserBulkExport(nodeId: String, db: Int, keys: List<String>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/browser/bulk-export", mapOf("db" to db, "keys" to keys))
    suspend fun browserDiff(nodeId: String, leftDb: Int, rightDb: Int, leftKey: String, rightKey: String): Map<String, Any?> =
        request(
            "POST",
            "/api/nodes/${enc(nodeId)}/browser/diff",
            mapOf("leftDb" to leftDb, "rightDb" to rightDb, "leftKey" to leftKey, "rightKey" to rightKey)
        )
    suspend fun getBrowserBookmarks(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/browser/bookmarks")
    suspend fun toggleBrowserBookmark(nodeId: String, db: Int, key: String, type: String = "string", note: String = ""): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/browser/bookmarks", mapOf("db" to db, "key" to key, "type" to type, "note" to note))
    suspend fun seedBrowserDemo(nodeId: String, db: Int): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/browser/seed-demo", mapOf("db" to db))
    suspend fun importDbRecords(nodeId: String, db: Int, records: List<Map<String, Any?>>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/db-import", mapOf("db" to db, "records" to records), longTimeout = true)
    suspend fun cloneKey(nodeId: String, fromDb: Int, toDb: Int, key: String, newKey: String = key): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/key-clone", mapOf("fromDb" to fromDb, "toDb" to toDb, "key" to key, "newKey" to newKey))

    suspend fun getCliCatalog(): Map<String, Any?> = request("GET", "/api/cli/catalog")
    suspend fun remoteCliExec(nodeId: String, db: Int, command: String, readOnlyGuard: Boolean = false): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/cli/exec", mapOf("db" to db, "command" to command, "readOnlyGuard" to readOnlyGuard))
    suspend fun runCliBench(nodeId: String, db: Int, command: String, iterations: Int = 10, readOnlyGuard: Boolean = true): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/cli/bench", mapOf("db" to db, "command" to command, "iterations" to iterations, "readOnlyGuard" to readOnlyGuard))
    suspend fun remoteCliPipeline(nodeId: String, db: Int, script: String, atomic: Boolean): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/cli/pipeline", mapOf("db" to db, "script" to script, "atomic" to atomic))
    suspend fun getCliHistory(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/cli/history")
    suspend fun getCliSnippets(): Map<String, Any?> = request("GET", "/api/cli/snippets")
    suspend fun saveCliSnippet(
        name: String,
        db: Int,
        code: String,
        mode: String = "pipeline",
        atomic: Boolean = false,
        tags: List<String> = emptyList()
    ): Map<String, Any?> =
        request("POST", "/api/cli/snippets", mapOf("name" to name, "code" to code, "mode" to mode, "atomic" to atomic, "db" to db, "tags" to tags))
    suspend fun deleteCliSnippet(id: String): Map<String, Any?> =
        request("DELETE", "/api/cli/snippets/${enc(id)}")

    suspend fun fetchWsTicket(bearerToken: String, nodeId: String? = null): Map<String, Any?> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/v1/ws-ticket")
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $bearerToken")
            .apply { if (!nodeId.isNullOrBlank()) header("X-Node-Id", nodeId) }
            .post("{}".toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val map = runCatching { HubFrameContract.parseJsonObject(gson, raw) }.getOrNull().orEmpty()
            if (!resp.isSuccessful || map["ok"] == false) {
                throw HubApiException(map["error"]?.toString() ?: "Failed to mint WS ticket (HTTP ${resp.code})", resp.code)
            }
            map
        }
    }

    suspend fun executeGatewayCommand(db: Int, command: List<Any>, bearerToken: String, nodeId: String? = null): Map<String, Any?> = withContext(Dispatchers.IO) {
        val path = if (!nodeId.isNullOrBlank()) "/v1/${enc(nodeId)}/db/$db" else "/db/$db"
        val req = Request.Builder()
            .url("${baseUrl()}$path")
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $bearerToken")
            .post(gson.toJson(command).toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val map = runCatching { HubFrameContract.parseJsonObject(gson, raw) }.getOrNull().orEmpty()
            if (!resp.isSuccessful || map["ok"] == false) {
                throw HubApiException(map["error"]?.toString() ?: "Gateway command failed (HTTP ${resp.code})", resp.code)
            }
            map
        }
    }

    // --- Performance ---
    suspend fun getNodePerformance(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/perf/overview?live=1")
    suspend fun runPerfProbe(nodeId: String, samples: Int = 20, db: Int = 0): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/perf/probe", mapOf("samples" to samples, "db" to db))
    suspend fun runPerfProbeFull(
        nodeId: String,
        profile: String,
        db: Int = 0,
        samples: Int = 20,
        concurrency: Int = 2,
        payloadBytes: Int = 128
    ): Map<String, Any?> =
        request(
            "POST",
            "/api/nodes/${enc(nodeId)}/perf/probe",
            mapOf("profile" to profile, "db" to db, "samples" to samples, "concurrency" to concurrency, "payloadBytes" to payloadBytes)
        )
    suspend fun getPerfSlowlog(nodeId: String, count: Int = 30): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/perf/slowlog?count=$count")
    suspend fun getPerfPrometheus(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/perf/prometheus")
    suspend fun exportPerfReport(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/perf/export", longTimeout = true)
    suspend fun analyzePerfDb(nodeId: String, db: Int = 0): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/perf/analyze-db", mapOf("db" to db))
    suspend fun resetPerfSlowlog(nodeId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/perf/slowlog/reset")
    suspend fun flushPerfHotcache(nodeId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/perf/hotcache/flush")
    suspend fun resetPerfMetrics(nodeId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/perf/reset-metrics")

    // --- Databases, Tokens & Connected Apps ---
    suspend fun getDbsLiveSync(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/dbs/live-sync?probe=1")
    suspend fun configureDb(nodeId: String, db: Int, name: String, desc: String = "", createToken: Boolean = false, color: String = "#ff405e"): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/dbs", mapOf("db" to db, "name" to name, "desc" to desc, "color" to color, "createToken" to createToken))
    suspend fun resetDbMeta(nodeId: String, db: Int): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/dbs/$db/reset-meta")
    suspend fun getTokensOverview(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/tokens/overview?live=1")
    suspend fun createTokenAdvanced(
        nodeId: String,
        name: String,
        dbs: List<Int>,
        role: String,
        keyPrefix: String = "",
        rateLimitPerMin: Int = 600,
        expiresInDays: Int = 0,
        allowedIps: String = "",
        description: String = "",
        tags: String = "",
        customToken: String = "",
        relayPolicy: String = "auto",
        allowedContinents: String = "",
        allowedCountries: String = ""
    ): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>(
            "name" to name, "dbs" to dbs, "allowedDbs" to dbs, "role" to role,
            "keyPrefix" to keyPrefix, "rateLimitPerMin" to rateLimitPerMin,
            "expiresInDays" to expiresInDays, "allowedIps" to allowedIps,
            "description" to description, "tags" to tags,
            "relayPolicy" to relayPolicy.ifBlank { "auto" }
        )
        if (allowedContinents.isNotBlank()) body["allowedContinents"] = allowedContinents
        if (allowedCountries.isNotBlank()) body["allowedCountries"] = allowedCountries
        if (customToken.isNotBlank()) body["customToken"] = customToken
        return request("POST", "/api/nodes/${enc(nodeId)}/tokens/create-advanced", body)
    }
    suspend fun patchTokenPolicy(nodeId: String, tokenId: String, patch: Map<String, Any?>): Map<String, Any?> =
        request("PATCH", "/api/nodes/${enc(nodeId)}/tokens/${enc(tokenId)}", patch)
    suspend fun bulkRevokeTokens(nodeId: String, tokenIds: List<String> = emptyList(), revokeAll: Boolean = false): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/tokens/bulk-revoke", mapOf("tokenIds" to tokenIds, "revokeAll" to revokeAll))
    suspend fun rotateToken(nodeId: String, tokenId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/tokens/${enc(tokenId)}/rotate")
    suspend fun pauseToken(nodeId: String, tokenId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/tokens/${enc(tokenId)}/pause")
    suspend fun toggleTokenRole(nodeId: String, tokenId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/tokens/${enc(tokenId)}/toggle-role")
    suspend fun revokeToken(nodeId: String, tokenId: String): Map<String, Any?> =
        request("DELETE", "/api/nodes/${enc(nodeId)}/tokens/${enc(tokenId)}")
    suspend fun verifyTokenUri(nodeId: String, uri: String, livePing: Boolean = true): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/tokens/verify-uri", mapOf("uri" to uri, "livePing" to livePing))
    suspend fun testTokenPrefix(nodeId: String, tokenId: String, command: String, keyPrefix: String = ""): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/tokens/test-prefix", mapOf("tokenId" to tokenId, "command" to command, "keyPrefix" to keyPrefix))
    suspend fun pingDb(nodeId: String, db: Int): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/dbs/$db/ping")
    suspend fun protectDb(nodeId: String, db: Int, protected: Boolean, env: String = "prod"): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/dbs/$db/protect", mapOf("protected" to protected, "env" to env))
    suspend fun quickProvisionDb(nodeId: String, db: Int, name: String, template: String = "ecom_sessions"): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/dbs/$db/quick-provision", mapOf("name" to name, "template" to template))
    suspend fun cloneDb(nodeId: String, fromDb: Int, toDb: Int, pattern: String = "*", limit: Int = 50, prefixAdd: String = ""): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/dbs/$fromDb/clone", mapOf("toDb" to toDb, "pattern" to pattern, "limit" to limit, "prefixAdd" to prefixAdd))

    suspend fun getAppsOverview(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/apps/overview")
    suspend fun pingAppConnection(nodeId: String, connId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/apps/${enc(connId)}/ping")
    suspend fun pingAllApps(nodeId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/apps/ping-all")
    suspend fun broadcastAppsNotice(nodeId: String, message: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/apps/broadcast-notice", mapOf("message" to message))
    suspend fun disconnectAppConnection(nodeId: String, connId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/connections/${enc(connId)}/disconnect")
    suspend fun disconnectAllApps(nodeId: String, db: Int? = null, ip: String? = null): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>()
        if (db != null) body["db"] = db
        if (!ip.isNullOrBlank()) body["ip"] = ip
        return request("POST", "/api/nodes/${enc(nodeId)}/apps/disconnect-all", body)
    }
    suspend fun updateIpFirewall(nodeId: String, action: String, ip: String? = null, strictAllowlist: Boolean? = null): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>("action" to action)
        if (ip != null) b["ip"] = ip
        if (strictAllowlist != null) b["strictAllowlist"] = strictAllowlist
        return request("POST", "/api/nodes/${enc(nodeId)}/apps/ip-firewall", b)
    }

    // --- Alerts & Remote Backups ---
    suspend fun getNodeAlertsOverview(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/alerts/overview")
    suspend fun ackAlert(nodeId: String, alertId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/alerts/${enc(alertId)}/ack")
    suspend fun resolveAlert(nodeId: String, alertId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/alerts/${enc(alertId)}/resolve")
    suspend fun muteAlerts(nodeId: String, minutes: Int = 60): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/alerts/mute", mapOf("minutes" to minutes))
    suspend fun bulkAlertAction(nodeId: String, action: String, scope: String = "all", alertId: String? = null): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>("action" to action, "scope" to scope)
        if (!alertId.isNullOrBlank()) body["alertId"] = alertId
        return request("POST", "/api/nodes/${enc(nodeId)}/alerts/bulk", body)
    }
    suspend fun simulateAlert(nodeId: String, severity: String = "warn"): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/alerts/simulate", mapOf("severity" to severity))
    suspend fun bulkResolveAlerts(nodeId: String): Map<String, Any?> =
        bulkAlertAction(nodeId, "resolve_all", "all", null)
    suspend fun saveAlertConfig(nodeId: String, body: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/alert-config", body)
    suspend fun testAlertWebhook(nodeId: String, webhookUrl: String? = null): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/alerts/test-webhook", if (!webhookUrl.isNullOrBlank()) mapOf("webhookUrl" to webhookUrl) else emptyMap())

    suspend fun getNodeBackupsOverview(nodeId: String): Map<String, Any?> =
        request("GET", "/api/nodes/${enc(nodeId)}/backups/overview")
    suspend fun createRemoteNodeBackup(nodeId: String, encrypt: Boolean = true): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/backups/create", mapOf("encrypt" to encrypt), longTimeout = true)
    suspend fun verifyRemoteNodeBackup(nodeId: String, backupId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/backups/verify", mapOf("backupId" to backupId), longTimeout = true)
    suspend fun restoreRemoteNodeBackup(nodeId: String, backupId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/backups/restore", mapOf("backupId" to backupId, "confirm" to "RESTORE"), longTimeout = true)
    suspend fun saveBackupPolicy(nodeId: String, intervalMin: Int, retentionCount: Int, encrypt: Boolean): Map<String, Any?> =
        request(
            "POST",
            "/api/nodes/${enc(nodeId)}/backups/policy",
            mapOf("backupIntervalMin" to intervalMin, "backupRetentionCount" to retentionCount, "backupEncrypt" to encrypt)
        )

    // --- Multi-Provider External Backups (Supabase / Turso / MongoDB) ---
    suspend fun getExternalBackupTargets(): Map<String, Any?> =
        request("GET", "/api/backups/targets")
    suspend fun createExternalBackupTarget(body: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/backups/targets", body)
    suspend fun updateExternalBackupTarget(targetId: String, patch: Map<String, Any?>): Map<String, Any?> =
        request("PATCH", "/api/backups/targets/${enc(targetId)}", patch)
    suspend fun setDefaultExternalBackupTarget(targetId: String): Map<String, Any?> =
        request("POST", "/api/backups/targets/${enc(targetId)}/set-default")
    suspend fun deleteExternalBackupTarget(targetId: String): Map<String, Any?> =
        request("DELETE", "/api/backups/targets/${enc(targetId)}")
    suspend fun testExternalBackupTarget(targetId: String): Map<String, Any?> =
        request("POST", "/api/backups/targets/${enc(targetId)}/test", longTimeout = true)
    suspend fun runExternalBackup(nodeId: String): Map<String, Any?> =
        request("POST", "/api/backups/run", mapOf("nodeId" to nodeId), longTimeout = true)
    suspend fun getExternalBackupSnapshots(limit: Int = 20): Map<String, Any?> =
        request("GET", "/api/backups/snapshots?limit=$limit")
    suspend fun restoreExternalSnapshot(snapshotId: String, targetId: String?, nodeId: String): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>("snapshotId" to snapshotId, "nodeId" to nodeId, "confirm" to "RESTORE")
        if (!targetId.isNullOrBlank()) body["targetId"] = targetId
        return request("POST", "/api/backups/restore", body, longTimeout = true)
    }
    suspend fun getSupabaseOAuthStartUrl(platform: String = "android"): Map<String, Any?> =
        request("GET", "/api/backups/oauth/supabase/start?platform=${enc(platform)}&json=1")
    suspend fun getSupabaseOAuthPending(session: String): Map<String, Any?> =
        request("GET", "/api/backups/oauth/supabase/pending?session=${enc(session)}")
    suspend fun selectSupabaseOAuthProject(body: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/backups/oauth/supabase/select-project", body)
    suspend fun saveBackupPolicyFull(nodeId: String, body: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/backups/policy", body)
    suspend fun createCloudSnapshot(nodeId: String): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/backups/cloud-snapshot", longTimeout = true)
    suspend fun deleteCloudSnapshot(nodeId: String, generationId: String): Map<String, Any?> =
        request("DELETE", "/api/nodes/${enc(nodeId)}/backups/cloud-snapshots/${enc(generationId)}")

    // --- Logs & Errors ---
    suspend fun getLogsAnalytics(range: String = "24h", nodeId: String = ""): Map<String, Any?> =
        request("GET", "/api/logs/analytics?range=${enc(range)}${if (nodeId.isNotBlank()) "&nodeId=${enc(nodeId)}" else ""}")
    suspend fun getActivityLogs(category: String = "ALL", query: String = "", limit: Int = 80): Map<String, Any?> =
        request("GET", "/api/logs/activity?category=${enc(category)}&q=${enc(query)}&limit=$limit")
    suspend fun getActivityLogsFull(
        nodeId: String = "",
        category: String = "ALL",
        level: String = "ALL",
        range: String = "24h",
        query: String = "",
        page: Int = 1,
        limit: Int = 50
    ): Map<String, Any?> =
        request(
            "GET",
            "/api/logs/activity?nodeId=${enc(nodeId)}&category=${enc(category)}&level=${enc(level)}&range=${enc(range)}&q=${enc(query)}&page=$page&limit=$limit"
        )
    suspend fun getErrorLogs(limit: Int = 80): Map<String, Any?> =
        request("GET", "/api/logs/errors/list?limit=$limit")
    suspend fun getErrorLogsFull(
        nodeId: String = "",
        source: String = "ALL",
        statusGroup: String = "ALL",
        resolved: String = "open",
        range: String = "24h",
        query: String = "",
        page: Int = 1,
        limit: Int = 50
    ): Map<String, Any?> =
        request(
            "GET",
            "/api/logs/errors/list?nodeId=${enc(nodeId)}&source=${enc(source)}&statusGroup=${enc(statusGroup)}&resolved=${enc(resolved)}&range=${enc(range)}&q=${enc(query)}&page=$page&limit=$limit"
        )
    suspend fun resolveError(errorId: String, resolved: Boolean? = null): Map<String, Any?> =
        request("POST", "/api/logs/errors/${enc(errorId)}/resolve", if (resolved != null) mapOf("resolved" to resolved) else emptyMap())
    suspend fun deleteError(errorId: String): Map<String, Any?> =
        request("DELETE", "/api/logs/errors/${enc(errorId)}")
    suspend fun bulkResolveErrors(source: String? = null, code: String? = null, path: String? = null): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>()
        if (!source.isNullOrBlank()) b["source"] = source
        if (!code.isNullOrBlank()) b["code"] = code
        if (!path.isNullOrBlank()) b["path"] = path
        return request("POST", "/api/logs/errors/bulk-resolve", b)
    }
    suspend fun clearAllErrors(): Map<String, Any?> =
        request("DELETE", "/api/errors")
    suspend fun traceCorrelation(correlationId: String): Map<String, Any?> =
        request("GET", "/api/logs/trace/${enc(correlationId)}")
    suspend fun exportHubLogs(
        type: String,
        format: String,
        range: String = "24h",
        category: String = "ALL",
        level: String = "ALL",
        source: String = "ALL",
        resolved: String = "all"
    ): Map<String, Any?> =
        request(
            "POST",
            "/api/logs/export",
            mapOf("type" to type, "format" to format, "range" to range, "category" to category, "level" to level, "source" to source, "resolved" to resolved),
            longTimeout = true
        )
    suspend fun purgeHubLogs(target: String, olderThanDays: Int = 14): Map<String, Any?> =
        request("POST", "/api/logs/purge", mapOf("target" to target, "olderThanDays" to olderThanDays))

    // --- Integrations: GitHub & Render ---
    suspend fun getGithubStatus(): Map<String, Any?> = request("GET", "/api/github/status")
    suspend fun getGithubHealth(): Map<String, Any?> = request("GET", "/api/github/health")
    suspend fun getGithubWorkflows(refresh: Boolean = false): Map<String, Any?> =
        request("GET", "/api/github/workflows${if (refresh) "?refresh=1" else ""}")
    suspend fun getGithubOAuthUrl(switchAccount: Boolean = false): Map<String, Any?> =
        request("GET", "/api/github/oauth/start?disclaimerAccepted=1${if (switchAccount) "&switchAccount=1" else ""}")
    suspend fun connectGithubPat(token: String, repo: String = ""): Map<String, Any?> =
        request("POST", "/api/github/connect-pat", mapOf("token" to token, "repo" to repo))
    suspend fun disconnectGithub(): Map<String, Any?> = request("POST", "/api/github/disconnect")
    suspend fun updateGithubSettings(repo: String, branch: String): Map<String, Any?> =
        request("POST", "/api/github/settings", mapOf("repoName" to repo, "repo" to repo, "branch" to branch))
    suspend fun updateGithubSettingsFull(patch: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/github/settings", patch)
    suspend fun launchGithubWorkflow(reason: String = "mobile_launch"): Map<String, Any?> =
        request("POST", "/api/github/launch", mapOf("reason" to reason))
    suspend fun launchGithubWorkflowFull(slotOverride: String? = null, runtimeMin: Int? = null, profile: String? = null, runnerMemory: String? = null, reason: String = "mobile_launch"): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>("reason" to reason)
        if (!slotOverride.isNullOrBlank()) b["slotOverride"] = slotOverride
        if (runtimeMin != null) b["runtimeMin"] = runtimeMin
        if (!profile.isNullOrBlank()) b["profile"] = profile
        if (!runnerMemory.isNullOrBlank()) b["runnerMemory"] = runnerMemory
        return request("POST", "/api/github/launch", b)
    }
    suspend fun rotateGithubWorkflow(): Map<String, Any?> = request("POST", "/api/github/rotate")
    suspend fun rotateGithubWorkflowFull(slotOverride: String? = null, runtimeMin: Int? = null, profile: String? = null, nodeId: String? = null): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>()
        if (!slotOverride.isNullOrBlank()) b["slotOverride"] = slotOverride
        if (runtimeMin != null) b["runtimeMin"] = runtimeMin
        if (!profile.isNullOrBlank()) b["profile"] = profile
        if (!nodeId.isNullOrBlank()) b["nodeId"] = nodeId
        return request("POST", "/api/github/rotate", b)
    }
    suspend fun pauseGithubWorkflow(paused: Boolean): Map<String, Any?> =
        request("POST", "/api/github/pause", mapOf("paused" to paused))
    suspend fun cancelGithubRun(runId: String): Map<String, Any?> =
        request("POST", "/api/github/runs/${enc(runId)}/cancel")
    suspend fun deleteGithubRun(runId: String): Map<String, Any?> =
        request("DELETE", "/api/github/runs/${enc(runId)}")
    suspend fun getGithubRunLogs(runId: String): Map<String, Any?> =
        request("GET", "/api/github/runs/${enc(runId)}/logs")
    suspend fun purgeStaleGithubRuns(keepLatest: Int = 10): Map<String, Any?> =
        request("POST", "/api/github/runs/purge-stale", mapOf("keepLatest" to keepLatest))
    suspend fun reconcileGithubRuns(): Map<String, Any?> = request("POST", "/api/github/runs/reconcile-now")
    suspend fun forceResetGithubRunner(): Map<String, Any?> = request("POST", "/api/github/force-reset-runner")
    suspend fun getGithubWorkflowPreview(slot: String = "a"): Map<String, Any?> =
        request("GET", "/api/github/workflow/preview?slot=${enc(slot)}")
    suspend fun syncGithubWorkflow(): Map<String, Any?> = request("POST", "/api/github/workflow/sync")
    suspend fun rotateGithubSlotSecret(slot: String): Map<String, Any?> =
        request("POST", "/api/github/secrets/rotate-slot", mapOf("slot" to slot))
    suspend fun testGithubBridge(bridgeMongoUri: String = ""): Map<String, Any?> =
        request("POST", "/api/github/bridge/test", if (bridgeMongoUri.isNotBlank()) mapOf("bridgeMongoUri" to bridgeMongoUri) else emptyMap())
    suspend fun getGithubBridgeOps(): Map<String, Any?> = request("GET", "/api/github/bridge/ops")
    suspend fun clearGithubDlq(): Map<String, Any?> = request("POST", "/api/github/bridge/dlq/clear")
    suspend fun dismissGithubDlq(dlqId: String): Map<String, Any?> = request("POST", "/api/github/bridge/dlq/${enc(dlqId)}/dismiss")

    suspend fun getRenderOverview(): Map<String, Any?> = request("GET", "/api/render/overview")
    suspend fun toggleRenderKeepalive(nodeId: String, enabled: Boolean, url: String = ""): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/keepalive", mapOf("paused" to !enabled, "enabled" to enabled, "keepAliveUrl" to url))
    suspend fun toggleRenderKeepaliveFull(nodeId: String, keepAliveUrl: String, intervalMin: Int, paused: Boolean): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/keepalive", mapOf("keepAliveUrl" to keepAliveUrl, "intervalMin" to intervalMin, "paused" to paused))
    suspend fun pingRenderNow(nodeId: String): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/ping-now")
    suspend fun setRenderDeployHook(nodeId: String, deployHookUrl: String): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/deploy-hook", mapOf("deployHookUrl" to deployHookUrl))
    suspend fun clearRenderDeployHook(nodeId: String): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/deploy-hook", mapOf("clear" to true))
    suspend fun tuneRenderMemory(nodeId: String, maxMemory: String, policy: String): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/memory-tune", mapOf("maxmemory" to maxMemory, "policy" to policy))
    suspend fun redeployRender(nodeId: String): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/redeploy")
    suspend fun failoverAttachRender(nodeId: String, primaryNodeId: String, detach: Boolean = false, syncNow: Boolean = true): Map<String, Any?> =
        request("POST", "/api/render/nodes/${enc(nodeId)}/failover-attach", mapOf("primaryNodeId" to primaryNodeId, "detach" to detach, "syncNow" to syncNow))

    // --- Render Connect (render-orchestrator / render-connect) ---
    // Session-cookie auth (requireAuth). The Render API key is sent once to the
    // hub over HTTPS; the hub stores it encrypted and never returns it.
    suspend fun getRenderConnectStatus(refresh: Boolean = false): Map<String, Any?> =
        request("GET", "/api/render/connect/status${if (refresh) "?refresh=1" else ""}")
    suspend fun validateRenderConnectKey(apiKey: String): Map<String, Any?> =
        request("POST", "/api/render/connect/validate", mapOf("apiKey" to apiKey))
    suspend fun provisionRenderConnect(
        apiKey: String,
        ownerId: String = "",
        serviceName: String = "",
        region: String = "singapore",
        plan: String = "free",
        replace: Boolean = false
    ): Map<String, Any?> =
        request(
            "POST", "/api/render/connect/provision",
            mapOf(
                "apiKey" to apiKey, "ownerId" to ownerId, "serviceName" to serviceName,
                "region" to region, "plan" to plan, "replace" to replace
            )
        )
    suspend fun wakeRenderConnect(): Map<String, Any?> =
        request("POST", "/api/render/connect/wake")
    suspend fun disconnectRenderConnect(deleteService: Boolean = true): Map<String, Any?> =
        request("POST", "/api/render/connect/disconnect", mapOf("deleteService" to deleteService))
    suspend fun getRenderBlueprint(serviceName: String = "", region: String = "singapore", maxMemory: String = "220mb"): Map<String, Any?> =
        request("GET", "/api/render/blueprint?serviceName=${enc(serviceName)}&region=${enc(region)}&maxMemory=${enc(maxMemory)}")

    // --- Sponsor (public, no auth; UTR submit uses X-Requested-With header) ---
    suspend fun getPublicSponsor(): Map<String, Any?> = request("GET", "/api/public/sponsor")
    suspend fun getSponsorSupporters(): Map<String, Any?> = request("GET", "/api/public/sponsor/supporters")
    suspend fun submitSponsorUtr(amount: Int, utr: String, supporterName: String = "", note: String = ""): Map<String, Any?> =
        request("POST", "/api/public/sponsor/utr", mapOf("amount" to amount, "utr" to utr, "supporterName" to supporterName, "note" to note))

    // --- Profile, Security Shield, BYO MongoDB & Settings ---
    suspend fun getProfileOverview(): Map<String, Any?> = request("GET", "/api/profile/overview")
    suspend fun updateProfile(displayName: String): Map<String, Any?> =
        request("POST", "/api/profile/update", mapOf("displayName" to displayName))
    suspend fun updateProfileFull(patch: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/profile/update", patch)
    suspend fun updateProfilePreferences(patch: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/profile/preferences", patch)
    suspend fun sendEmailVerificationCode(email: String): Map<String, Any?> =
        request("POST", "/api/profile/email/send-code", mapOf("email" to email))
    suspend fun verifyEmailCode(code: String): Map<String, Any?> =
        request("POST", "/api/profile/email/verify-code", mapOf("code" to code))
    suspend fun updateEmailIntegration(address: String, enabled: Boolean, events: Map<String, Boolean>? = null, disconnect: Boolean = false): Map<String, Any?> {
        if (disconnect) return request("POST", "/api/profile/integrations/email", mapOf("disconnect" to true))
        val b = mutableMapOf<String, Any?>("address" to address, "enabled" to enabled)
        if (events != null) b["events"] = events
        return request("POST", "/api/profile/integrations/email", b)
    }
    suspend fun testEmailIntegration(address: String = ""): Map<String, Any?> =
        request("POST", "/api/profile/integrations/email/test", if (address.isNotBlank()) mapOf("address" to address) else emptyMap())
    suspend fun exportProfileData(): Map<String, Any?> =
        request("GET", "/api/profile/export", longTimeout = true)
    suspend fun connectOfficialTelegramBot(): Map<String, Any?> =
        request("POST", "/api/profile/integrations/telegram/official-link")
    suspend fun updateTelegramIntegration(botToken: String, chatId: String, enabled: Boolean, events: Map<String, Boolean>? = null, disconnect: Boolean = false): Map<String, Any?> {
        if (disconnect) return request("POST", "/api/profile/integrations/telegram", mapOf("disconnect" to true))
        val b = mutableMapOf<String, Any?>("botToken" to botToken, "chatId" to chatId, "enabled" to enabled)
        if (events != null) b["events"] = events
        return request("POST", "/api/profile/integrations/telegram", b)
    }
    suspend fun updateInteractiveTelegramBot(enabled: Boolean, allowFailover: Boolean, allowPanicRevoke: Boolean): Map<String, Any?> =
        request(
            "POST",
            "/api/profile/integrations/telegram/interactive",
            mapOf("enabled" to enabled, "allowFailover" to allowFailover, "allowPanicRevoke" to allowPanicRevoke)
        )
    suspend fun testTelegramIntegration(): Map<String, Any?> =
        request("POST", "/api/profile/integrations/telegram/test")
    suspend fun updateWebhookIntegration(url: String, enabled: Boolean, events: Map<String, Boolean>? = null, disconnect: Boolean = false): Map<String, Any?> {
        if (disconnect) return request("POST", "/api/profile/integrations/webhook", mapOf("disconnect" to true))
        val b = mutableMapOf<String, Any?>("url" to url, "enabled" to enabled)
        if (events != null) b["events"] = events
        return request("POST", "/api/profile/integrations/webhook", b)
    }
    suspend fun testWebhookIntegration(): Map<String, Any?> =
        request("POST", "/api/profile/integrations/webhook/test")
    suspend fun voteWaitlist(connectorId: String): Map<String, Any?> =
        request("POST", "/api/profile/integrations/waitlist", mapOf("connectorId" to connectorId))
    suspend fun panicRevokeAllTokens(): Map<String, Any?> =
        request("POST", "/api/profile/panic-revoke-all-tokens")
    suspend fun getSecurityThreats(): Map<String, Any?> = request("GET", "/api/security/threats")
    suspend fun fleetCompare(leftNodeId: String, rightNodeId: String): Map<String, Any?> =
        request("POST", "/api/fleet/compare", mapOf("leftNodeId" to leftNodeId, "rightNodeId" to rightNodeId))
    suspend fun fleetCompare(nodeIds: List<String>): Map<String, Any?> {
        val left = nodeIds.getOrNull(0).orEmpty()
        val right = nodeIds.getOrNull(1).orEmpty()
        return fleetCompare(left, right)
    }
    suspend fun runPerfProbeWithProfile(nodeId: String, profile: String, samples: Int = 20, db: Int = 0): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/perf/probe", mapOf("profile" to profile, "samples" to samples, "db" to db))

    suspend fun getByoMongoStatus(): Map<String, Any?> = request("GET", "/api/storage/byo-mongo")
    suspend fun testByoMongo(mongoUri: String): Map<String, Any?> =
        request("POST", "/api/storage/byo-mongo/test", mapOf("mongoUri" to mongoUri))
    suspend fun saveByoMongo(mongoUri: String, useForSnapshots: Boolean = true, useForBridge: Boolean = true): Map<String, Any?> =
        request("POST", "/api/storage/byo-mongo", mapOf("mongoUri" to mongoUri, "useForSnapshots" to useForSnapshots, "useForBridge" to useForBridge))
    suspend fun deleteByoMongo(): Map<String, Any?> = request("DELETE", "/api/storage/byo-mongo")

    suspend fun getBackupConfig(): Map<String, Any?> = request("GET", "/api/storage/backup-config")
    suspend fun updateBackupConfig(
        backupProvider: String,
        byoMongoUri: String? = null,
        tursoUrl: String? = null,
        tursoAuthToken: String? = null
    ): Map<String, Any?> {
        val cleanProvider = backupProvider.trim().lowercase()
        val body = linkedMapOf<String, Any?>(
            "backupEnabled" to (cleanProvider != "none"),
            "backupProvider" to cleanProvider
        )
        if (!byoMongoUri.isNullOrBlank()) body["byoMongoUri"] = byoMongoUri.trim()
        if (!tursoUrl.isNullOrBlank()) body["tursoUrl"] = tursoUrl.trim()
        if (!tursoAuthToken.isNullOrBlank()) body["tursoAuthToken"] = tursoAuthToken.trim()
        return request("POST", "/api/storage/backup-config", body)
    }

    suspend fun getNodeSettings(nodeId: String): Map<String, Any?> = request("GET", "/api/nodes/${enc(nodeId)}/settings")
    suspend fun saveNodeSettings(nodeId: String, settings: Map<String, Any?>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/settings", settings)
    suspend fun saveNodePrivacy(nodeId: String, privacy: Map<String, Boolean>): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/privacy", privacy)
    suspend fun wipeNodeTelemetry(nodeId: String): Map<String, Any?> =
        request("DELETE", "/api/nodes/${enc(nodeId)}/telemetry")
    suspend fun rotateNodeMasterPassword(nodeId: String, customPass: String = ""): Map<String, Any?> =
        request("POST", "/api/nodes/${enc(nodeId)}/master-password", mapOf("password" to customPass))

    // --- Support Tickets & Founder Admin Controls ---
    suspend fun getSupportSummary(): Map<String, Any?> = request("GET", "/api/support/summary")
    suspend fun getSupportTickets(status: String = "", category: String = ""): Map<String, Any?> =
        request("GET", "/api/support/tickets?status=${enc(status)}&category=${enc(category)}")
    suspend fun createSupportTicket(subject: String, category: String, priority: String, message: String): Map<String, Any?> =
        request("POST", "/api/support/tickets", mapOf("subject" to subject, "category" to category, "priority" to priority, "message" to message))
    suspend fun createSupportTicketFull(
        subject: String,
        category: String,
        priority: String,
        message: String,
        preferredChannel: String = "hub",
        telegramHandle: String = "",
        meetingSlot: String = "",
        externalUrl: String = "",
        attachments: List<Map<String, Any?>> = emptyList(),
        context: Map<String, Any?>? = null
    ): Map<String, Any?> {
        val body = mutableMapOf<String, Any?>(
            "subject" to subject,
            "category" to category,
            "priority" to priority,
            "message" to message,
            "preferredChannel" to preferredChannel
        )
        if (telegramHandle.isNotBlank()) body["telegramHandle"] = telegramHandle
        if (meetingSlot.isNotBlank()) body["meetingSlot"] = meetingSlot
        if (externalUrl.isNotBlank()) body["externalUrl"] = externalUrl
        if (attachments.isNotEmpty()) body["attachments"] = attachments
        if (context != null) body["context"] = context
        return request("POST", "/api/support/tickets", body)
    }
    suspend fun getSupportTicketDetail(ticketId: String): Map<String, Any?> =
        request("GET", "/api/support/tickets/${enc(ticketId)}")
    suspend fun replySupportTicket(
        ticketId: String,
        text: String,
        asAdmin: Boolean = false,
        nextStatus: String? = null,
        sendTelegram: Boolean = false,
        sendEmail: Boolean = false
    ): Map<String, Any?> {
        val b = mutableMapOf<String, Any?>("text" to text, "asAdmin" to asAdmin, "sendTelegram" to sendTelegram, "sendEmail" to sendEmail)
        if (!nextStatus.isNullOrBlank()) b["nextStatus"] = nextStatus
        return request("POST", "/api/support/tickets/${enc(ticketId)}/reply", b)
    }
    suspend fun getAdminSupportTickets(status: String = "", category: String = "", query: String = ""): Map<String, Any?> =
        request("GET", "/api/support/admin/tickets?status=${enc(status)}&category=${enc(category)}&q=${enc(query)}")
    suspend fun directTelegramSupportTicket(ticketId: String, message: String = ""): Map<String, Any?> =
        request("POST", "/api/support/admin/tickets/${enc(ticketId)}/direct-telegram", if (message.isNotBlank()) mapOf("message" to message) else emptyMap())
    suspend fun updateSupportTicketStatus(ticketId: String, status: String): Map<String, Any?> =
        request("POST", "/api/support/admin/tickets/${enc(ticketId)}/status", mapOf("status" to status))
    suspend fun deleteSupportTicket(ticketId: String, attachmentsOnly: Boolean = false): Map<String, Any?> =
        request("DELETE", "/api/support/admin/tickets/${enc(ticketId)}${if (attachmentsOnly) "?attachmentsOnly=1" else ""}")

    // --- Founder / Admin Sponsor Tips Ledger ---
    suspend fun getAdminSponsorTips(): Map<String, Any?> = request("GET", "/api/admin/sponsor/tips")
    suspend fun updateAdminSponsorTipStatus(tipId: String, status: String): Map<String, Any?> =
        request("POST", "/api/admin/sponsor/tips/${enc(tipId)}/status", mapOf("status" to status))
    suspend fun deleteAdminSponsorTip(tipId: String): Map<String, Any?> =
        request("DELETE", "/api/admin/sponsor/tips/${enc(tipId)}")
    suspend fun getCloudCredentials(): Map<String, Any?> = request("GET", "/api/cloud/credentials")
    suspend fun createCloudCredential(provider: String, serviceName: String, allowedServiceId: String = "", ttlDays: Int = 0): Map<String, Any?> =
        request("POST", "/api/cloud/credentials", mapOf("provider" to provider, "serviceName" to serviceName, "allowedServiceId" to allowedServiceId, "ttlDays" to ttlDays))
    suspend fun rotateCloudCredential(credId: String): Map<String, Any?> =
        request("POST", "/api/cloud/credentials/${enc(credId)}/rotate")
    suspend fun revokeCloudCredential(credId: String): Map<String, Any?> =
        request("DELETE", "/api/cloud/credentials/${enc(credId)}")

    // --- DB Registry + Live Switch + Scheduled Switch ---
    // Session-cookie auth like every other hub route. A DB keeps its name
    // and URL across node deletion / live switch; only assignment moves.
    suspend fun getDbRegistry(): DbRegistrySnapshot =
        DbRegistryContract.parseRegistry(request("GET", "/api/dbs"))

    suspend fun createDb(name: String, logicalIndex: Int? = null): DbRecord? {
        val res = request("POST", "/api/dbs", DbRegistryContract.createDbBody(name, logicalIndex))
        return DbRegistryContract.parseDb(res["db"])
    }

    /** force=true is required by the hub when the DB is still assigned. */
    suspend fun deleteDb(dbId: String, force: Boolean = false): Map<String, Any?> =
        request("DELETE", "/api/dbs/${enc(dbId)}${if (force) "?force=1" else ""}")

    /** nodeId = null unassigns; sent as explicit JSON null per contract. */
    suspend fun assignDbs(dbIds: List<String>, nodeId: String?): List<String> {
        val res = request(
            "POST", "/api/dbs/assign",
            DbRegistryContract.assignBody(dbIds, nodeId),
            includeNulls = true
        )
        return DbRegistryContract.parseIdList(res["assigned"])
    }

    /**
     * Preflight returns {ok:false, tests:[...]} on a failed check instead of
     * an error body, so ok=false must not throw here - the caller needs the
     * per-test pass/fail list. HTTP errors (401/404/500) still throw.
     */
    suspend fun preflightDbTransfer(dbIds: List<String>, toNodeId: String): DbPreflightResult {
        val res = request(
            "POST", "/api/dbs/transfer/preflight",
            DbRegistryContract.transferBody(dbIds, toNodeId),
            allowOkFalse = true
        )
        return DbRegistryContract.parsePreflight(res)
    }

    /** Hub re-runs its checks; {ok:false, error} surfaces as HubApiException. */
    suspend fun transferDbs(dbIds: List<String>, toNodeId: String): List<String> {
        val res = request(
            "POST", "/api/dbs/transfer",
            DbRegistryContract.transferBody(dbIds, toNodeId)
        )
        return DbRegistryContract.parseIdList(res["transferred"])
    }

    suspend fun getDbSchedules(): List<DbScheduleRecord> =
        DbRegistryContract.parseSchedules(request("GET", "/api/dbs/schedules"))

    /** runAtIsoUtc must be ISO-8601 UTC (DbRegistryContract.epochMsToIsoUtc). */
    suspend fun createDbSchedule(
        dbIds: List<String>,
        fromNodeId: String?,
        toNodeId: String,
        runAtIsoUtc: String
    ): DbScheduleRecord? {
        val res = request(
            "POST", "/api/dbs/schedules",
            DbRegistryContract.scheduleBody(dbIds, fromNodeId, toNodeId, runAtIsoUtc),
            includeNulls = true
        )
        return DbRegistryContract.parseSchedule(res["schedule"])
    }

    suspend fun deleteDbSchedule(scheduleId: String): Map<String, Any?> =
        request("DELETE", "/api/dbs/schedules/${enc(scheduleId)}")
}
