<div align="center">

**🌐 Sprache:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · **Deutsch** · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Zero-Trust Self-Hosted Edge-Redis-Cloud

**Verwandeln Sie jedes Android-Smartphone, Termux-Gerät, jeden PC oder VPS in eine Ende-zu-Ende-verschlüsselte Redis-Cloud — ohne offene Ports, mit 4-stufigem Routing und 5 SDK-Sprachen.**

</div>

---

## Highlights (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE:** Ephemeres `X25519`, `Ed25519`-signiertes `RelaySessionGrant`, `HKDF-SHA256`, `AES-256-GCM`, Padding-Buckets (`256B / 1KB / 4KB / 16KB`) und strikter Replay-Schutz.
- **Global-First-Plattform:** 14 Sprachen (inkl. Arabisch RTL), automatische lokale Zeitzone, Happy Eyeballs (RFC 8305) und dynamisches RTT-Auto-Drain.
- **Globale Hub-Föderation:** Opt-in-Peering per Klick (`redrelay federation join`) ohne Weitergabe von Benutzerdaten oder Redis-Keys.

## 4-stufiger Verbindungs-Wasserfall

| Stufe | Modus | Ziellatenz | Timeout / Race | Beschreibung |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Gleiches WLAN / Hotspot, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), 14-KB-Chunking, DTLS-Lock |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | Paralleles RTT-Race über die Top-3-Relays |
| **Tier 4** | `TIER4_HUB_WSS` | Garantiert | Fallback | Central-Hub-TLS-WebSocket-Relay |

## Schnellstart

```bash
npm install -g redrelay@3.4.0
npm install redrelay-sdk@3.4.1
pip install "redrelay-py==3.4.0"
go get github.com/jackxcreation/redrelay-go@v3.4.0
```

```bash
redrelay relay start
redrelay federation status
redrelay federation join
```

Weitere Details im [`englischen README`](../../README.md) und in [`llms.txt`](../../llms.txt).
