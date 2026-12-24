# RedRelay Android - Privacy Inventory & Play Declarations

Last audited: 2026-12-23 (app v4.0.0, versionCode 40000). This is the
source-of-truth inventory for the privacy policy and Play Console forms.
It describes what the code actually sends, verified against
TelemetryCollector, HubUplinkClient, CentralHubApiClient and the manifest.

## What leaves the device, and where

All traffic goes to the hub the user configured (default
https://redrelay.onrender.com) over HTTPS/WSS, except optional offsite
backup to the user's own S3/R2 endpoint (HTTPS only, user-configured).

Account/session (Central Hub REST):
- Username/email + password on login/signup (TLS only, never stored).
- HttpOnly session cookie, stored on-device sealed with Android Keystore
  AES-256-GCM; sent only to the exact hub host (host-only).
- Optional integrations the user pastes in: GitHub PAT, Render API key,
  Telegram bot token, webhook URL, S3 keys. Sent once to the hub over TLS;
  S3 secret also sealed on-device. Render/GitHub keys are not persisted
  by the app itself.

Edge-node uplink (WSS, only when linked + node running):
- Node id, device id (random, app-generated), device name, agent version.
- Node secret in the WebSocket handshake header (TLS only).
- Redis commands/results relayed between hub and the local engine.
- Audit log lines (command name, key name truncated to 80 chars, size,
  duration; credential/script command arguments redacted). Live-pushed
  only while connected.
- Telemetry every 60s by default (15s floor), per privacy toggles:
  - deviceInfo (default ON): brand, model, Android version/SDK, SoC,
    CPU arch/cores, total RAM, device name.
  - battery (default ON): percentage, charging/plugged/status/health,
    temperature, current, voltage.
  - network (default ON): transport type, carrier/operator name,
    cellular generation (needs READ_PHONE_STATE), Wi-Fi link speed and
    signal dBm, up/down throughput, daily byte counters.
  - networkDetails (default OFF): Wi-Fi SSID and local IP address.
  - gps (default OFF): last-known latitude/longitude (6dp), altitude,
    accuracy, speed, provider, fix time. Only with location permission;
    no active GPS polling (last-known only).
  - Always (node health): CPU/memory/storage usage, thermal zones,
    uptime, Redis summary (key counts per DB, top command names, slowlog
    command names with arguments redacted), alerts.

No advertising SDK, no analytics SDK, no crash-reporting SDK, no
third-party trackers. No data is sold. Backups are AES-256-GCM + scrypt
encrypted before optional S3 upload.

## Permissions and Play declarations

- INTERNET, ACCESS_NETWORK_STATE, ACCESS_WIFI_STATE, CHANGE_WIFI_STATE:
  hub uplink, Wi-Fi lock, network telemetry. No declaration form.
- FOREGROUND_SERVICE + FOREGROUND_SERVICE_DATA_SYNC: the edge node is a
  long-running Redis + uplink. Play FGS declaration required: type
  dataSync, justification = user-started persistent data sync/relay node
  with visible notification and Stop action. Note Android 15+ dataSync
  runtime quota + boot-start restrictions (app handles via resume
  notification).
- WAKE_LOCK: partial wake lock while node runs (renewed by watchdog).
- RECEIVE_BOOT_COMPLETED: optional auto-start/resume notice.
- REQUEST_IGNORE_BATTERY_OPTIMIZATIONS: user-initiated exemption so the
  node is not killed; Play requires core-functionality justification.
- POST_NOTIFICATIONS: foreground-service + resume notifications.
- READ_PHONE_STATE (optional, runtime): cellular generation/operator
  telemetry only. App installs and runs fully without it
  (uses-feature telephony required=false). No IMEI/serial/number read.
- ACCESS_COARSE/FINE_LOCATION (optional, runtime): Wi-Fi SSID (Android
  requirement) and opt-in GPS telemetry. required=false features.
- ACCESS_BACKGROUND_LOCATION (optional, runtime): only if the user
  enables GPS telemetry for a background node. Play background-location
  declaration + prominent disclosure + video required if shipped with
  this permission; consider removing it for the Play build and keeping
  foreground-only location, since GPS is last-known-only today.

Data safety form mapping: account info (email/username), device info,
approximate/precise location (only if user enables GPS - declare as
collected, optional, for app functionality), app activity (Redis/audit
metadata), diagnostics (battery/thermal/network). Encrypted in transit:
yes. Deletion: account deletion exists in-app (Account & Security).

## Release signing status

- Release build is fail-closed: without keystore.properties (git-ignored,
  user-held) Gradle produces app-release-unsigned.apk; it never falls
  back to debug keys. Minify + shrinkResources are on.
- USER DECISION: create the upload keystore, store it + passwords
  offline (loss = cannot update the Play listing), decide Play App
  Signing enrolment, and never commit keystore.properties.

## TLS pinning decision

Not pinned, deliberately: the hub host is user-configurable (self-hosted
hubs, Render domain changes), so SPKI pinning would break legitimate
setups and brick nodes on certificate rotation. Mitigations instead:
system trust anchors only, cleartext disabled except loopback,
redirects refused on the REST client, wss-only uplink with host+port
binding, WebView SSL errors fail closed. Revisit only if a single
first-party hub domain becomes mandatory, with backup pins + expiry.

## Root / tamper posture (report only)

No root detection, Play Integrity, or anti-tamper checks are implemented,
and none are recommended as hard blocks: the user base runs custom ROMs,
Termux and rooted edge phones, and the node secret is already
Keystore-sealed with allowBackup=false and backup/device-transfer
exclusions. On a rooted device a local attacker can read app-private
files (config secrets stay sealed, but the live Redis dataset snapshot
and redis.conf are plaintext inside the sandbox with 0600 perms).
Optional future: Play Integrity verdict shown as a warning badge in the
hub, never as a lockout.
