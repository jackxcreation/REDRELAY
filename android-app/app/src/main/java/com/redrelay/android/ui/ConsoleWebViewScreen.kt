package com.redrelay.android.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.net.http.SslError
import androidx.core.net.toUri
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.google.gson.Gson
import com.redrelay.android.RedRelayApp
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrShapes
import java.net.URI

/**
 * Bidirectional session cookie bridge between AndroidKeyStore-backed OkHttp CookieJar
 * and Android WebView CookieManager, strictly restricted to the configured Central Hub origin.
 */
object WebSessionCookieBridge {
    fun syncHubToWebView(app: RedRelayApp) {
        runCatching {
            val baseUrl = app.hubApi.currentBaseUrl()
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            val headers = app.hubApi.exportSessionHeadersForWebView()
            headers.forEach { setCookie ->
                cm.setCookie(baseUrl, setCookie)
            }
            cm.flush()
        }
    }

    fun syncWebViewToHub(app: RedRelayApp): Boolean {
        return runCatching {
            val baseUrl = app.hubApi.currentBaseUrl()
            val cm = CookieManager.getInstance()
            val raw = cm.getCookie(baseUrl)
            app.hubApi.importWebViewCookieHeader(raw)
        }.getOrDefault(false)
    }

    fun clearAll() {
        runCatching {
            val cm = CookieManager.getInstance()
            cm.removeSessionCookies(null)
            cm.removeAllCookies(null)
            cm.flush()
        }
    }
}

class AndroidConsoleJsBridge(
    private val app: RedRelayApp,
    private val currentUrlProvider: () -> String
) {
    private val gson = Gson()

    private fun isTrustedOrigin(): Boolean {
        val url = currentUrlProvider()
        val hub = app.configManager.loadCached().hubUrl
        return try {
            val u = URI(url)
            val h = URI(hub)
            fun port(uri: URI): Int =
                if (uri.port != -1) uri.port
                else if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
            // Host + scheme + effective port: a service on another port of
            // the hub host is a different origin and gets no bridge access.
            u.host.equals(h.host, ignoreCase = true) &&
                u.scheme.equals(h.scheme, ignoreCase = true) &&
                port(u) == port(h)
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun getDeviceInfo(): String {
        if (!isTrustedOrigin()) return "{}"
        val cfg = app.configManager.loadCached()
        return gson.toJson(app.telemetryCollector.buildDeviceProfile(cfg))
    }

    @JavascriptInterface
    fun getLocalStatus(): String {
        if (!isTrustedOrigin()) return "{}"
        val cfg = app.configManager.loadCached()
        val rt = RedRelayForegroundService.runtimeState.value
        val up = app.hubUplink.status.value
        return gson.toJson(
            mapOf(
                "platform" to "android_native",
                "running" to rt.running,
                "redisBackend" to rt.redisBackend,
                "powerMode" to rt.powerMode,
                "tempC" to rt.tempC,
                "batteryPct" to rt.batteryPct,
                "uplinkConnected" to up.connected,
                "linked" to cfg.linked,
                "nodeId" to cfg.nodeId
            )
        )
    }

    @JavascriptInterface
    fun startNode(): Boolean {
        if (!isTrustedOrigin()) return false
        RedRelayForegroundService.startService(app)
        return true
    }

    @JavascriptInterface
    fun stopNode(): Boolean {
        if (!isTrustedOrigin()) return false
        RedRelayForegroundService.stopService(app)
        return true
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun ConsoleWebViewScreen(
    targetUrl: String,
    homeUrl: String,
    onUrlChange: (String) -> Unit,
    onBack: (() -> Unit)? = null
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var progress by remember { mutableIntStateOf(100) }
    var currentTitle by remember { mutableStateOf(targetUrl) }
    var currentPageUrl by remember { mutableStateOf(targetUrl) }
    var canGoBack by remember { mutableStateOf(false) }
    var loadError by remember { mutableStateOf<String?>(null) }

    // Never leave a live WebView (with its JS bridge) behind on dispose.
    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.let { wv ->
                runCatching {
                    wv.stopLoading()
                    wv.removeJavascriptInterface("RedRelayAndroid")
                    wv.webChromeClient = null
                    wv.webViewClient = WebViewClient()
                    wv.destroy()
                }
            }
            webViewRef = null
        }
    }

    BackHandler(enabled = canGoBack) {
        webViewRef?.goBack()
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(RrColors.BgRoot)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(RrColors.SurfacePrimary)
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                IconButton(onClick = {
                    if (webViewRef?.canGoBack() == true) webViewRef?.goBack()
                    else onBack?.invoke()
                }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = RrColors.TextPrimary)
                }
                IconButton(onClick = {
                    WebSessionCookieBridge.syncHubToWebView(app)
                    webViewRef?.loadUrl(homeUrl)
                    onUrlChange(homeUrl)
                }) {
                    Icon(Icons.Filled.Home, contentDescription = "Console Home", tint = RrColors.Info)
                }
                Text(
                    text = runCatching { URI(currentTitle).host ?: "Console" }.getOrDefault("Console"),
                    color = RrColors.TextSecondary,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 4.dp)
                )
            }
            IconButton(onClick = { webViewRef?.reload() }) {
                Icon(Icons.Filled.Refresh, contentDescription = "Reload", tint = RrColors.TextPrimary)
            }
        }

        if (progress < 100) {
            LinearProgressIndicator(
                progress = { progress / 100f },
                modifier = Modifier.fillMaxWidth(),
                color = RrColors.Crimson,
                trackColor = RrColors.SurfaceSecondary
            )
        }

        Box(modifier = Modifier.fillMaxSize()) {
            if (loadError != null) {
                Column(
                    modifier = Modifier.fillMaxSize().padding(24.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Text("Console unavailable", color = RrColors.TextPrimary)
                    Text(
                        loadError!!,
                        color = RrColors.TextSecondary,
                        modifier = Modifier.padding(vertical = 8.dp)
                    )
                    Button(onClick = {
                        loadError = null
                        webViewRef?.reload()
                    }) { Text("Retry") }
                }
            }
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    WebView(ctx).apply {
                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        cm.setAcceptThirdPartyCookies(this, false)
                        WebSessionCookieBridge.syncHubToWebView(app)

                        settings.javaScriptEnabled = true
                        settings.domStorageEnabled = true
                        settings.allowFileAccess = false
                        settings.allowContentAccess = false
                        @Suppress("DEPRECATION")
                        settings.allowFileAccessFromFileURLs = false
                        @Suppress("DEPRECATION")
                        settings.allowUniversalAccessFromFileURLs = false
                        settings.cacheMode = WebSettings.LOAD_DEFAULT
                        settings.safeBrowsingEnabled = true
                        settings.mediaPlaybackRequiresUserGesture = true
                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        settings.useWideViewPort = true
                        settings.loadWithOverviewMode = true
                        settings.userAgentString = "${settings.userAgentString} RedRelayAndroid/4.0.0"

                        addJavascriptInterface(AndroidConsoleJsBridge(app) { currentPageUrl }, "RedRelayAndroid")

                        webChromeClient = object : WebChromeClient() {
                            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                progress = newProgress
                            }
                        }
                        webViewClient = object : WebViewClient() {
                            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                                // Bridge origin checks need the real URL, but
                                // the title bar must never display query
                                // strings (pair codes/tokens) or leak them
                                // into recents screenshots.
                                if (!url.isNullOrBlank()) { currentTitle = url; currentPageUrl = url }
                                loadError = null
                                canGoBack = view?.canGoBack() == true
                            }

                            override fun onReceivedError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                error: android.webkit.WebResourceError?
                            ) {
                                if (request?.isForMainFrame == true) {
                                    loadError = error?.description?.toString()
                                        ?: "Console failed to load. Check hub connection."
                                }
                            }

                            override fun onPageFinished(view: WebView?, url: String?) {
                                canGoBack = view?.canGoBack() == true
                                if (!url.isNullOrBlank()) {
                                    val hubHost = runCatching { URI(app.configManager.loadCached().hubUrl).host }.getOrNull()
                                    val curHost = runCatching { URI(url).host }.getOrNull()
                                    if (hubHost != null && curHost.equals(hubHost, ignoreCase = true)) {
                                        WebSessionCookieBridge.syncWebViewToHub(app)
                                    }
                                    currentPageUrl = url
                                    onUrlChange(url)
                                }
                            }

                            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                                // Fail closed on invalid TLS certificates
                                handler?.cancel()
                            }

                            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                                val u = request?.url?.toString() ?: return false
                                val hubHost = runCatching { URI(app.configManager.loadCached().hubUrl).host }.getOrNull()
                                val reqHost = request.url?.host?.lowercase()
                                // Exact host or true subdomain only:
                                // contains("github.com") also matched
                                // evilgithub.com and github.com.evil.example.
                                fun isHostOrSubdomain(host: String?, domain: String): Boolean =
                                    host == domain || host?.endsWith(".$domain") == true
                                val allowedInWebView = (u.startsWith("https://") && (reqHost.equals(hubHost, ignoreCase = true) || isHostOrSubdomain(reqHost, "github.com") || isHostOrSubdomain(reqHost, "google.com"))) ||
                                    u.startsWith("http://127.0.0.1") || u.startsWith("http://localhost")
                                if (allowedInWebView) return false
                                runCatching {
                                    ctx.startActivity(Intent(Intent.ACTION_VIEW, u.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                                }
                                return true
                            }
                        }
                        // Validate the initial URL too, not just navigations.
                        val hubHost = runCatching { URI(app.configManager.loadCached().hubUrl).host }.getOrNull()
                        val targetHost = runCatching { URI(targetUrl).host }.getOrNull()
                        val targetOk = (targetUrl.startsWith("https://") &&
                            (targetHost.equals(hubHost, ignoreCase = true) ||
                                targetHost?.lowercase()?.let { it == "github.com" || it.endsWith(".github.com") || it == "google.com" || it.endsWith(".google.com") } == true)) ||
                            targetUrl.startsWith("http://127.0.0.1") || targetUrl.startsWith("http://localhost")
                        loadUrl(if (targetOk) targetUrl else homeUrl)
                        webViewRef = this
                    }
                },
                update = { wv ->
                    if (wv.url != targetUrl && targetUrl.contains("/pair")) {
                        WebSessionCookieBridge.syncHubToWebView(app)
                        wv.loadUrl(targetUrl)
                    }
                }
            )
        }
    }
}

/**
 * In-app hardened OAuth WebView dialog used for GitHub Login/Signup OAuth and
 * GitHub Actions Workflow OAuth connection without leaving the app or exposing
 * credentials across untrusted origins.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun InAppOAuthDialog(
    title: String,
    startUrl: String,
    onCompleted: (landedUrl: String) -> Unit,
    onError: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var progress by remember { mutableIntStateOf(0) }
    var finished by remember { mutableStateOf(false) }

    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.let { wv ->
                runCatching {
                    wv.stopLoading()
                    wv.webChromeClient = null
                    wv.webViewClient = WebViewClient()
                    wv.destroy()
                }
            }
            webViewRef = null
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            modifier = Modifier
                .fillMaxWidth(0.95f)
                .fillMaxHeight(0.86f),
            shape = RrShapes.large,
            color = RrColors.BgRoot
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(RrColors.SurfacePrimary)
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(title, color = RrColors.TextPrimary, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Filled.Close, contentDescription = "Close OAuth", tint = RrColors.TextPrimary)
                    }
                }
                if (progress in 1..99) {
                    LinearProgressIndicator(
                        progress = { progress / 100f },
                        modifier = Modifier.fillMaxWidth(),
                        color = RrColors.Info,
                        trackColor = RrColors.SurfaceSecondary
                    )
                }
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        WebView(ctx).apply {
                            val cm = CookieManager.getInstance()
                            cm.setAcceptCookie(true)
                            cm.setAcceptThirdPartyCookies(this, false)
                            WebSessionCookieBridge.syncHubToWebView(app)

                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            settings.safeBrowsingEnabled = true
                            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                            settings.userAgentString = "${settings.userAgentString} RedRelayAndroid/4.0.0"

                            val hubBase = app.hubApi.currentBaseUrl()
                            val hubHost = runCatching { URI(hubBase).host?.lowercase() }.getOrNull()

                            webChromeClient = object : WebChromeClient() {
                                override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                    progress = newProgress
                                }
                            }
                            webViewClient = object : WebViewClient() {
                                override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                                    handler?.cancel()
                                    if (!finished) {
                                        finished = true
                                        onError("TLS certificate validation failed during OAuth")
                                    }
                                }

                                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                                    val host = request?.url?.host?.lowercase().orEmpty()
                                    val scheme = request?.url?.scheme?.lowercase().orEmpty()
                                    val allowed = scheme == "https" && (
                                        (hubHost != null && host == hubHost) ||
                                            host == "github.com" || host.endsWith(".github.com")
                                        )
                                    return !allowed
                                }

                                override fun onPageFinished(view: WebView?, url: String?) {
                                    if (finished || url.isNullOrBlank()) return
                                    val uri = runCatching { URI(url) }.getOrNull() ?: return
                                    val host = uri.host?.lowercase().orEmpty()
                                    val path = uri.path.orEmpty()
                                    val query = uri.query.orEmpty()
                                    if (hubHost != null && host == hubHost && !path.startsWith("/api/auth/github/start") && !path.startsWith("/api/github/oauth/start") && !path.startsWith("/api/github/oauth/callback")) {
                                        if (query.contains("gh_err=")) {
                                            finished = true
                                            val errCode = query.substringAfter("gh_err=").substringBefore("&")
                                            onError("GitHub OAuth failed: $errCode")
                                        } else if (path.startsWith("/console") || path.startsWith("/dashboard") || path.startsWith("/pair") || query.contains("gh=connected") || path.startsWith("/login")) {
                                            if (path.startsWith("/login") && !WebSessionCookieBridge.syncWebViewToHub(app)) {
                                                // Landed on login without session; stay or report error
                                                return
                                            }
                                            WebSessionCookieBridge.syncWebViewToHub(app)
                                            finished = true
                                            onCompleted(url)
                                        }
                                    }
                                }
                            }
                            loadUrl(startUrl)
                            webViewRef = this
                        }
                    }
                )
            }
        }
    }
}
