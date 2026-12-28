# ☕ `redrelay-java` — Zero-Dependency Java 17+ SDK (`v3.4.0`)

[![Version](https://img.shields.io/badge/redrelay--java-v3.4.0-f89820?style=for-the-badge&logo=openjdk)](./pom.xml)
[![Conformance](https://img.shields.io/badge/RRM1-Golden%20Vectors-00e599?style=for-the-badge)](../docs/conformance/rrm1-vectors.json)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Java 17+ SDK for RedRelay `v3.4.0` with **zero required external dependencies** — powered by built-in JCE (`X25519`, `Ed25519`, `AES/GCM/NoPadding`, `HmacSHA256`) and `java.net.http.WebSocket`. Supports both synchronous and `CompletableFuture` async APIs.

## Maven / Gradle (`v3.4.0`)

```xml
<dependency>
  <groupId>io.github.jackxcreation</groupId>
  <artifactId>redrelay</artifactId>
  <version>3.4.0</version>
</dependency>
```

```gradle
implementation 'io.github.jackxcreation:redrelay:3.4.0'
```

## Quick Start

```java
import com.redrelay.RedRelay;

try (RedRelay r = RedRelay.fromEnv()) {
    r.set("hello", "world", new RedRelay.SetOptions().ex(60));
    System.out.println(r.get("hello") + " via " + r.activeTransportTier());
}
```

## Features (`v3.4.0`)
- **`RRM1` E2EE (`MeshCrypto.java`):** Byte-for-byte match against `docs/conformance/rrm1-vectors.json` (RFC 7748 all-zero rejection, `REDRELAY-MESH-GRANT-V1\n`, `REDRELAY-WEBRTC-SIGNAL-V1\n`, `AES-256-GCM`, padding buckets, monotonic anti-replay).
- **4-Tier Waterfall (`MeshClient.java`):** `TIER1_LAN` (`250 ms`), `TIER2_WEBRTC_P2P` (`1500 ms` pluggable `WebRtcTransport.PeerAdapter`), `TIER3_REGIONAL_RELAY` (`300 ms` Top-3 RTT race), `TIER4_HUB_WSS`.
- **Full Command & Resilience Parity:** Happy Eyeballs (`150 ms` stagger), `bootstrapHubUrls` rotation, `< 500 ms` `migrateTo`, single-frame encrypted `sendPipelineAsync` (up to 500 cmds), `429` jittered backoff (never retrying backpressure 429s), and sync + `CompletableFuture` Redis helpers.

## Verification

```bash
mvn -B -q test-compile
java -cp target/classes:target/test-classes com.redrelay.UriTest
java -cp target/classes:target/test-classes com.redrelay.ConformanceTest
```

See root [`README.md`](../README.md) and [`llms.txt`](../llms.txt).
