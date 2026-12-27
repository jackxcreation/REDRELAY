# RedRelay Android Edge Node App (Pure Kotlin + Jetpack Compose)

Standalone Android APK turning any spare Android phone (2 GB to 12 GB RAM) into a self-healing **Edge Redis Node** and **Mobile Fleet Controller** — downloadable from [GitHub Releases (`v3.3.0`)](https://github.com/jackxcreation/REDRELAY/releases).

## Key Features

1. **Auto-Hardware Detection & Adaptive Profiler (`DeviceTierProfiler.kt`)**
   - Detects RAM (`ActivityManager.MemoryInfo`, `isLowRamDevice`), free internal storage (`StatFs`), CPU cores, and Android SDK version automatically with zero user input.
   - Assigns one of 3 deterministic profiles and displays an **"Auto-Tuned: LITE / BALANCED / PRO"** badge on setup and Settings:
     - **LITE** (≤3 GB RAM / low-RAM / <2 GB free storage): `64 MB` (`≤2 GB`) or `96 MB` Redis cap, `8` DBs, `1` direct peer (hard cap `2`), `15s` telemetry, `10s` backup flush, animations & live chart redraws paused (`30 FPS`).
     - **BALANCED** (4–6 GB RAM & ≥2 GB free storage): `256 MB` Redis cap, `16` DBs, `2` direct peers (hard cap `3`), `10s` telemetry, `5s` backup flush, `60 FPS` animations & live charts.
     - **PRO** (>6 GB RAM & ≥4 GB free storage): `512 MB` Redis cap, `32` DBs, `4` direct peers, `8s` telemetry, `5s` backup flush, `60 FPS` animations & live charts.
2. **Embedded Pure Kotlin Redis Engine (`EmbeddedRedisServer.kt` + `RedisManager.kt`)**
   - Runs out-of-the-box RESP2 engine on `127.0.0.1:6379` (with Strings, Hashes, Lists, Sets, ZSets, Streams, Pub/Sub, `BLPOP`/`BRPOP`, ACL fencing, and persistent snapshots), or executes bundled native `libredis-server.so` if placed under `app/src/main/jniLibs/arm64-v8a/`.
   - Automatically clamps `maxmemory` and `databases` to the detected `DeviceTier` ceiling on startup so phones never OOM.
3. **Battery-Safe Direct Peer Transport (`DirectPeerManager.kt`)**
   - Outbound `wss://` peer pipes using `Authorization: Bearer <jwt>` (never URL query params), TLS verification, strict IPv4/IPv6 SSRF blocking (including CGNAT `100.64.0.0/10`) with IP pinning + SNI preservation, mobile peer caps, low-battery cutoff (`<15%` discharging), and aggregated `direct_peer_stats` (ops, bytes, RAM, battery).
4. **BYO-MongoDB & Turso Cloud Backup (`BackupWorker.kt`)**
   - Supports both **Turso** (`TursoBackupStorageAdapter.kt` — LibSQL HTTP `/v2/pipeline` via OkHttp) and **MongoDB** (`MongoBackupStorageAdapter.kt` — pure-Kotlin TLS + SCRAM-SHA-256 + `OP_MSG` wire protocol, zero desktop `javax.naming` crashes).
   - Asynchronous dirty-key coalescing + circuit breaker (threshold `3`, `30s` cooldown) and `restoreFromBackup()`.
   - Configure directly inside **Settings → Cloud Backup (BYO-DB)**.
5. **Stable `ANDROID_ID` Fingerprinting (`DeviceFingerprint.kt`)**
   - Computes `SHA-256("redrelay-fp-v1:android:" + rawId)` from `Settings.Secure.ANDROID_ID` + manufacturer/model (never logging or transmitting raw `ANDROID_ID`).
   - Sent in pairing and `agent_hello` so reinstalling the APK automatically reclaims the existing node with zero duplicates.
6. **Native Telemetry, RRB3 Backups & Integrated Console**
   - Foreground service (`RedRelayForegroundService`), boot auto-start (`BootCompletedReceiver`), wake/Wi-Fi locks, AES-256-GCM `RRB3` backups + S3/R2 DR (`BackupManager`, `OffsiteS3Backup`), and WebView console (`ConsoleWebViewScreen`).

## Build & Unit Tests

```bash
cd android-app
./gradlew testDebugUnitTest assembleDebug
```

## Optional: Bundle Native C `redis-server` Binary

Place an Android ARM64 ELF binary at `app/src/main/jniLibs/arm64-v8a/libredis-server.so` (plus any dynamically linked `.so` libraries like `libssl.so` / `libcrypto.so`). `RedisManager` automatically detects and executes it from `nativeLibraryDir`.

## License

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
