<div align="center">

**🌐 Idioma:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · **Português** · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Nuvem Redis Edge Auto-Hospedada Zero-Trust

**Transforme qualquer celular Android, Termux, PC ou VPS em uma nuvem Redis criptografada de ponta a ponta — zero portas abertas, roteamento automático de 4 camadas e SDKs em 5 linguagens.**

</div>

---

## Destaques (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE:** `X25519` efêmero, `RelaySessionGrant` assinado com `Ed25519`, `HKDF-SHA256`, `AES-256-GCM`, padding fixo (`256B / 1KB / 4KB / 16KB`) e anti-replay monotônico.
- **Plataforma Global:** Interface em 14 idiomas (incluindo árabe RTL), fuso horário local automático, Happy Eyeballs (RFC 8305) e auto-drain com RTT dinâmico.
- **Federação Global de Hubs:** Peering opcional com 1 clique (`redrelay federation join`) sem compartilhar dados de usuários ou chaves Redis.

## Cascata automática de 4 camadas

| Camada | Modo | Latência alvo | Timeout / Corrida | Descrição |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Mesmo Wi-Fi / hotspot, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), blocos de 14 KB, trava DTLS |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | Corrida RTT paralela entre os 3 melhores relays |
| **Tier 4** | `TIER4_HUB_WSS` | Garantido | Fallback | Relay TLS WebSocket do Hub Central |

## Início rápido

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

Veja o [`README em inglês`](../../README.md) e [`llms.txt`](../../llms.txt).
