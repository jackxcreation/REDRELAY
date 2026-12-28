# 🐹 `redrelay-go` — Pure-Go SDK for RedRelay (`v3.4.0`)

[![Version](https://img.shields.io/badge/redrelay--go-v3.4.0-00add8?style=for-the-badge&logo=go)](./uri.go)
[![Conformance](https://img.shields.io/badge/RRM1-Golden%20Vectors-00e599?style=for-the-badge)](../docs/conformance/rrm1-vectors.json)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Pure-Go SDK for RedRelay `v3.4.0` featuring zero required external modules (`crypto/ecdh`, `crypto/ed25519`, `crypto/aes`, `net.Dialer` Happy Eyeballs, pure-Go RFC 6455 binary WebSocket with `TCP_NODELAY`), plus an optional build-tagged `pion/webrtc/v4` adapter (`-tags webrtc`) for Tier-2 WebRTC DataChannels.

## Install (`v3.4.0`)

```bash
go get github.com/jackxcreation/redrelay-go@v3.4.0
```

## Quick Start

```go
package main

import (
	"context"
	"fmt"
	"time"
	redrelay "github.com/jackxcreation/redrelay-go"
)

func main() {
	client, err := redrelay.NewFromEnv(redrelay.WithTimeout(10 * time.Second))
	if err != nil { panic(err) }
	defer client.Close()

	ctx := context.Background()
	_, _ = client.Set(ctx, "hello", "world", redrelay.WithEX(60))
	val, _ := client.Get(ctx, "hello")
	fmt.Println(val, client.ActiveTransportTier())
}
```

## Features (`v3.4.0`)
- **`RRM1` E2EE (`mesh_crypto.go`):** `X25519` ECDH + all-zero rejection, `Ed25519` `REDRELAY-MESH-GRANT-V1\n` & `REDRELAY-WEBRTC-SIGNAL-V1\n` verification, `HKDF-SHA256`, `AES-256-GCM` with `c2n`/`n2c` AAD labels and fixed padding buckets.
- **4-Tier Waterfall (`mesh_client.go`):** `TIER1_LAN` (`250 ms` parallel race), `TIER2_WEBRTC_P2P` (`1500 ms`, optional `webrtc_pion.go` via `-tags webrtc`), `TIER3_REGIONAL_RELAY` (`300 ms` Top-3 RTT race), `TIER4_HUB_WSS`.
- **Full Command & Resilience Parity:** `bootstrapHubUrls`, `429` token rate-limit jittered backoff (never retrying backpressure 429s), `< 500 ms` `MigrateTo`, single-frame encrypted `SendPipeline`, and full Redis helpers (`commands_extra.go`).

## Verification

```bash
go vet ./...
go test -race -v ./...
```

See root [`README.md`](../README.md) and [`docs/conformance/rrm1-vectors.json`](../docs/conformance/rrm1-vectors.json).
