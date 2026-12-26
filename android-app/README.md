# RedRelay Android (Pure Kotlin)

Standalone Pure Kotlin Android application combining:
1. **RedRelay Edge Node** (`RedRelayForegroundService`, `BootCompletedReceiver`, `HubUplinkClient` over TLS 1.3 WSS `/_agent/uplink`)
2. **Native Android Telemetry & Permissions** (replaces Termux + Termux:API + Termux:Boot + wake-lock with `BatteryManager`, `PowerManager` thermal status, `TelephonyManager`, `WifiManager`, `LocationManager`, `TrafficStats`, `PARTIAL_WAKE_LOCK`, `WifiLock`, Battery Optimization exemption, OEM AutoStart)
3. **Redis Engine** (`RedisManager` supports native `app/src/main/jniLibs/<abi>/libredis-server.so` over Unix socket/TCP, plus an out-of-the-box `EmbeddedRedisServer` Pure Kotlin RESP2 engine on `127.0.0.1:6379`)
4. **Encrypted RRB3 Backups & Offsite S3/R2 DR** (`BackupManager` AES-256-GCM + scrypt compatible with Node.js RedRelay agent, `OffsiteS3Backup` AWS SigV4)
5. **Integrated Central Hub Console** (`ConsoleWebViewScreen` loading `https://redrelay.onrender.com/console` with `window.RedRelayAndroid` JS bridge & in-app `/pair` approval)

## Optional: Bundle Native C `redis-server` Binary
If you want to run the native C Redis binary instead of the built-in Pure Kotlin RESP2 engine, place the Android ARM64 ELF binary as:
`app/src/main/jniLibs/arm64-v8a/libredis-server.so`
(along with any shared `.so` libraries like `libssl.so` / `libcrypto.so` if dynamically linked). `RedisManager` automatically detects and executes it from `nativeLibraryDir`.

## License

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)). You may use, copy, modify, and distribute this app under the terms of the Apache License, Version 2.0, provided you keep the required copyright, license, and NOTICE attributions.
