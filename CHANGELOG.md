# Changelog

All notable changes to the RedRelay monorepo are documented in this file.

## [3.4.0] - 2026-12-29

### Added
- **Unified Monorepo Version `3.4.0`:** Synchronized `central-hub`, `redrelay`, `redrelay-sdk`, `redrelay-py`, `redrelay-go`, `redrelay-rust`, `redrelay-java`, `android-app` (`versionCode = 40001`), `CITATION.cff`, and all documentation to `3.4.0`. Added automated parity test `central-hub/tests/version-parity.test.js`.
- **Zero-Trust `RRM1` Multi-Region Edge Relay Mesh:** Ephemeral `X25519` ECDH with RFC 7748 all-zero rejection, Hub-signed 30 s `Ed25519` `RelaySessionGrant` (`REDRELAY-MESH-GRANT-V1\n`), directional `HKDF-SHA256` keys, `AES-256-GCM` framing with `RRM1|<routeId>|<c2n|n2c>|<seqNo>[|<clientPubHex>]` AAD, fixed traffic-analysis padding buckets (`256B / 1KB / 4KB / 16KB + 4KB`), strict monotonic `seqNo` anti-replay, and signed `relay_integrity_violation` auto-quarantine.
- **Live 4-Tier Transport & WebRTC Hole Punching:** `TIER1_LAN` (`250 ms` race, `1–5 ms` Wi-Fi/hotspot), `TIER2_WEBRTC_P2P` (`1500 ms` timeout, ordered `"rrm1"` DataChannel with `14 KB` SCTP chunking and `REDRELAY-WEBRTC-SIGNAL-V1\n` DTLS fingerprint lock), `TIER3_REGIONAL_RELAY` (`300 ms` Top-3 parallel RTT race, `auto` / `official_only` / `strict_two_hop` policies), and `TIER4_HUB_WSS` fallback.
- **Global-First Platform & 14-Language i18n:** Full localization across Web Console and Android (`en`, `hi`, `es`, `fr`, `de`, `pt`, `ar` RTL, `ja`, `ko`, `zh`, `ru`, `id`, `tr`, `sw`), automatic local timezone/locale formatting, Happy Eyeballs (RFC 8305 `150 ms` stagger), dynamic rolling-median baseline RTT auto-drain (`ACTIVE -> DRAINING -> COOLDOWN -> READY`), metered-data guard, and per-token geo-fencing (`allowedContinents` / `allowedCountries`).
- **Global Hub Federation & Reciprocal Peering:** Opt-in Ed25519 challenge-response peering (`central-hub/src/federation.js`, `redrelay federation status/join/leave`, Web Console & Android Admin Vault UI) with zero shared user data and automatic quarantine on integrity violations.
- **5-Language SDK Conformance:** Shared golden fixture `docs/conformance/rrm1-vectors.json` verified across `redrelay-sdk`, `redrelay-py`, `redrelay-go`, `redrelay-rust`, and `redrelay-java` with `.github/workflows/sdk-conformance.yml`.
- **SEO, Multi-Language READMEs & AI Discoverability:** Upgraded root & sub-package READMEs, added 13 localized READMEs under `docs/i18n/`, plus `llms.txt` and `llms-full.txt`.

### Fixed
- Aligned `redrelay-go` and `redrelay-rust` `RRM1` grant domain prefix (`REDRELAY-MESH-GRANT-V1\n`), AAD direction labels (`c2n`/`n2c`), and `2 MiB` max frame plaintext size with `docs/conformance/rrm1-vectors.json`.

## [3.3.0] - Historical
- Autonomous Edge Redis agent (`redrelay@3.3.0`), Android APK hardware tiering (`LITE` / `BALANCED` / `PRO`), BYO MongoDB & Turso backup, Smart Hybrid Direct WSS (`RedRelayPeerServer`), and Founder Admin Vault hardening.
