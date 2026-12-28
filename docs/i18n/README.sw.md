<div align="center">

**🌐 Lugha:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · **Kiswahili**

# ⚡ RedRelay (`v3.4.0`) — Wingu la Redis la Zero-Trust Linalojipangisha

**Geuza simu yoyote ya Android, kifaa cha Termux, kompyuta au VPS kuwa wingu la Redis lililosimbwa mwisho-hadi-mwisho — bila kufungua bandari, uelekezaji wa ngazi 4 na SDK za lugha 5.**

</div>

---

## Vipengele Muhimu (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE:** `X25519` ya muda, `RelaySessionGrant` iliyosainiwa na `Ed25519`, `HKDF-SHA256`, `AES-256-GCM`, ujazaji wa pakiti (`256B / 1KB / 4KB / 16KB`), na ulinzi mkali wa anti-replay.
- **Jukwaa la Kimataifa:** Lugha 14 za kiolesura (ikiwemo Kiarabu RTL), saa za eneo kiotomatiki, Happy Eyeballs (RFC 8305), na auto-drain ya RTT inayobadilika.
- **Shirikisho la Hubs Duniani:** Kujiunga kwa hiari kwa kubofya mara 1 (`redrelay federation join`) bila kushiriki data ya watumiaji au funguo za Redis.

## Ngazi 4 za Muunganisho

| Ngazi | Hali | Muda wa Lengo | Kikomo / Mashindano | Maelezo |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Wi-Fi / hotspot sawa, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), vipande vya 14 KB, kufuli ya DTLS |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | Mashindano ya RTT kwa relay 3 bora ACTIVE |
| **Tier 4** | `TIER4_HUB_WSS` | Imehakikishwa | Mbadala | Relay ya TLS WebSocket ya Central Hub |

## Kuanza Haraka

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

Soma [`English README`](../../README.md) na [`llms.txt`](../../llms.txt) kwa maelezo kamili.
