# RedRelay Permission UX & Android 15/16 Platform Audit

Permissions are managed in a dedicated **Permission Center** (`More -> Android Permission Center`) instead of bundling unrelated permissions behind one generic button.

---

## 1. Non-Negotiable Privacy & UX Rules
1. **Never require GPS to run Redis or connect over Wi-Fi/4G/5G.** `TelemetryPrivacyConfig.gps` is `false` by default.
2. **Request contextually, never all at once**:
   - Starting Edge Node only checks **Notifications** (so Android displays the required Foreground Service notification) and respects user decline gracefully.
   - Enabling **Location Telemetry** shows an upfront privacy rationale sheet BEFORE calling Android's permission prompt; `ACCESS_BACKGROUND_LOCATION` can only be requested separately after `ACCESS_FINE_LOCATION` is granted.
   - Enabling detailed cellular generation (`5G NR` / `4G LTE`) offers `READ_PHONE_STATE` with an exact explanation.
3. **Real System Status**: Every status badge calls `ContextCompat.checkSelfPermission` or `PowerManager.isIgnoringBatteryOptimizations`. Switches never fake Android permission grants.
4. **Safe System Shortcuts**: Every system settings shortcut verifies `packageManager.resolveActivity(...) != null` before launching and falls back cleanly to App Details (`ACTION_APPLICATION_DETAILS_SETTINGS`).

---

## 2. Five Granular Permission Categories

| Category | Permissions / Checks | Essential? | Purpose |
|---|---|---|---|
| **A. Core Connectivity** | `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_STATE` | Essential (Install-time) | Encrypted Hub WSS uplink, local RESP2 loopback socket, Wi-Fi/cell transport checks. **GPS is not required.** |
| **B. Background Runtime** | `POST_NOTIFICATIONS` (API 33+), `FOREGROUND_SERVICE_DATA_SYNC`, `WAKE_LOCK`, `RECEIVE_BOOT_COMPLETED` | Edge Node Only | Persistent local Redis daemon notification, CPU/Wi-Fi lock holding, reboot recovery preferences. |
| **C. Hardware Telemetry** | `READ_PHONE_STATE` | Optional (Best-effort) | Distinguishes `5G NR`, `4G LTE`, `3G` radio generation. Basic traffic & battery sensors work without it. |
| **D. Privacy Location Features** | `ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION`, `ACCESS_BACKGROUND_LOCATION` | Strictly Opt-In (`OFF` by default) | Only for Wi-Fi SSID (Android 8.1+ OS restriction) or explicit GPS node coordinates in Hub telemetry. |
| **E. Battery & OEM Management** | `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, OEM AutoStart settings | Recommended (Edge 24x7) | Reduces Android Doze throttling. OEMs (Xiaomi/MIUI, OnePlus/ColorOS, Vivo, Huawei, Samsung) vary widely; expose honest OEM-specific guidance rather than fake uniformity. |

---

## 3. Android 15 (API 35) & Android 16 (API 36) Audit Findings & Fixes

### 3.1 Audit Issue Found in Existing Code (`BootCompletedReceiver.kt` + `AndroidManifest.xml`)
1. **Direct-Boot Crash Risk**: `AndroidManifest.xml` declared `android:directBootAware="true"` + `LOCKED_BOOT_COMPLETED`. Calling `ConfigManager(context).load()` before device unlock throws `IllegalStateException` because credential-encrypted `filesDir` and `AndroidKeyStore` are locked until unlock.
   - **Fix**: Remove `directBootAware="true"` and `LOCKED_BOOT_COMPLETED`; retain `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED` post-unlock only.
2. **Android 15/16 `dataSync` Boot-Start Restriction (`targetSdk = 35`)**:
   - On Android 15+, starting a `foregroundServiceType="dataSync"` foreground service directly inside `BOOT_COMPLETED` throws `ForegroundServiceStartNotAllowedException` unless explicitly exempted, and Android 15 enforces a **6-hour per 24h timeout quota** on `dataSync` services (`Service.onTimeout(startId, fgsType)`).
   - **Fix (Compliant, Zero Type-Spoofing)**:
     - Keep `foregroundServiceType="dataSync"` honestly (never spoof `mediaPlayback` or `location`).
     - In `BootCompletedReceiver`: verify `cfg.autoStartOnBoot && cfg.operatingMode == MODE_EDGE_AND_CONTROLLER`. On `Build.VERSION.SDK_INT >= 35` (or if `startForegroundService` throws `ForegroundServiceStartNotAllowedException` on API 31+), catch safely, log to `AuditLogger`, persist an honest `bootRecoveryNotice` explaining Android background FGS restrictions, and post a user-tappable **Resume RedRelay Edge Node** notification (if `POST_NOTIFICATIONS` is granted) so 1 tap starts the service as a user-initiated action!
     - Override `RedRelayForegroundService.onTimeout(startId, fgsType)` to flush Redis & telemetry cleanly, record `stopReason`, update notification, and call `stopSelf()` before Android throws `RemoteServiceException`.
