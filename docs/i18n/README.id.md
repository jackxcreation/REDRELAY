<div align="center">

**🌐 Bahasa:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · **Bahasa Indonesia** · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Cloud Redis Edge Self-Hosted Zero-Trust

**Ubah ponsel Android, Termux, PC, atau VPS mana pun menjadi cloud Redis terenkripsi end-to-end — tanpa port terbuka, routing otomatis 4 tingkat, dan SDK 5 bahasa.**

</div>

---

## Fitur Utama (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE:** `X25519` ephemeral, `RelaySessionGrant` bertanda tangan `Ed25519`, `HKDF-SHA256`, `AES-256-GCM`, padding tetap (`256B / 1KB / 4KB / 16KB`), dan anti-replay ketat.
- **Platform Global:** UI 14 bahasa (termasuk Arab RTL), zona waktu lokal otomatis, Happy Eyeballs (RFC 8305), dan auto-drain RTT dinamis.
- **Federasi Hub Global:** Peering opt-in 1-klik (`redrelay federation join`) tanpa berbagi data pengguna atau kunci Redis.

## Waterfall Koneksi 4 Tingkat

| Tingkat | Mode | Target Latensi | Timeout / Balapan | Deskripsi |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Wi-Fi / hotspot yang sama, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), chunk 14 KB, kunci DTLS |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | Balapan RTT paralel pada 3 relay ACTIVE teratas |
| **Tier 4** | `TIER4_HUB_WSS` | Terjamin | Fallback | Relay TLS WebSocket Central Hub |

## Mulai Cepat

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

Lihat [`English README`](../../README.md) dan [`llms.txt`](../../llms.txt) untuk dokumentasi lengkap.
