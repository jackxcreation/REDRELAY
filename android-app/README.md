# 📱 RedRelay Android App — Edge Redis Node, Opt-In Regional Relay & Mobile Vault (`v3.4.0`)

[![Version](https://img.shields.io/badge/Android%20APK-v3.4.0-3ddc84?style=for-the-badge&logo=android)](./app/build.gradle.kts)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Standalone Kotlin / Jetpack Compose Android APK (`versionName = "3.4.0"`, `versionCode = 40001`) turning any spare Android phone (2 GB–12 GB RAM) into a self-healing **Edge Redis Node**, optional **Zero-Trust Regional Relay**, and **Mobile Fleet & Federation Controller**.

## Highlights (`v3.4.0`)
- **Zero-Trust `RRM1` & Native WebRTC (`MeshCrypto.kt`, `WebRtcPeerTransport.kt`):** Full `X25519` + `Ed25519` + `AES-256-GCM` parity with Node.js, plus native WebRTC DataChannel (`io.github.webrtc-sdk:android`) with `14 KB` SCTP chunking and Hub-signed DTLS fingerprint locking.
- **Tier-1 Hotspot / Same-Wi-Fi LAN Fast-Path (`LanEndpointDetector.kt`):** Safely detects private IPv4 hotspot/Wi-Fi interfaces (`wlan*`, `ap*`, `swlan*`) while filtering cellular (`rmnet*`/`ccmni*`) and loopback addresses, handling Android 11+ SELinux restrictions cleanly.
- **Transparent Opt-In Regional Relay (`RelayEligibilityChecker.kt`, `RelayHealthMonitor.kt`, `RegionalRelayService.kt`):**
  - Strictly opt-in (never hidden): requires `>= 6 GB` RAM (`PRO` tier), `>= 1.5 GB` free RAM, `OPEN_IPV6` or Cone-NAT probe pass, battery/thermal baseline, and defaults to **Unmetered / Wi-Fi Only**.
  - Rolling-median baseline RTT 3-state auto-drain (`ACTIVE -> DRAINING -> COOLDOWN -> READY`) with 30 s anti-flapping hysteresis.
- **14-Language UI & RTL:** Complete `values-*/strings.xml` localization (`en`, `hi`, `es`, `fr`, `de`, `pt`, `ar` RTL, `ja`, `ko`, `zh`, `ru`, `id`, `tr`, `sw`) with in-app live language switching and local timezone formatting.
- **Mobile Admin Vault & Federation:** View/manage regional relays by region, toggle `communityRelaysEnabled`, and join/leave Global Hub Federation from the Admin Vault Relays tab.

## Build & Test

```bash
./gradlew testDebugUnitTest assembleDebug --no-daemon
```

See root [`README.md`](../README.md) and [`llms.txt`](../llms.txt).
