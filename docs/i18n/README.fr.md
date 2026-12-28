<div align="center">

**🌐 Langue :** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · **Français** · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Cloud Redis Edge Auto-Hébergé Zero-Trust

**Transformez n'importe quel téléphone Android, appareil Termux, PC ou VPS en cloud Redis chiffré de bout en bout — zéro port ouvert, routage automatique à 4 niveaux et SDKs en 5 langages.**

</div>

---

## Points forts (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE :** `X25519` éphémère, `RelaySessionGrant` signé `Ed25519`, `HKDF-SHA256`, `AES-256-GCM`, padding anti-analyse (`256B / 1KB / 4KB / 16KB`) et anti-replay monotone.
- **Conception mondiale :** Interface en 14 langues (avec arabe RTL), fuseau horaire local automatique, Happy Eyeballs (RFC 8305) et auto-drain selon le RTT de référence dynamique.
- **Fédération mondiale de Hubs :** Peering réciproque en 1 clic (`redrelay federation join`) sans jamais partager de comptes utilisateurs ni de clés Redis en clair.

## Cascade automatique à 4 niveaux

| Niveau | Mode | Latence cible | Timeout / Course | Description |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Même Wi-Fi / hotspot, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), découpage 14 Ko, verrou DTLS |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | Course RTT parallèle sur les 3 meilleurs relais |
| **Tier 4** | `TIER4_HUB_WSS` | Garanti | Fallback | Relais TLS WebSocket du Hub Central |

## Démarrage rapide

```bash
npm install -g redrelay@3.4.0
npm install redrelay-sdk@3.4.0
pip install "redrelay-py==3.4.0"
go get github.com/jackxcreation/redrelay-go@v3.4.0
```

```bash
redrelay relay start
redrelay federation status
redrelay federation join
```

Voir le [`README anglais`](../../README.md) et [`llms.txt`](../../llms.txt).
