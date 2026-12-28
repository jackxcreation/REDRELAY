<div align="center">

**🌐 Idioma:** [English](../../README.md) · [हिन्दी](README.hi.md) · **Español** · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Nube Redis Edge Autoalojada Zero-Trust

**Convierte cualquier teléfono Android, dispositivo Termux, PC o VPS en una nube Redis cifrada de extremo a extremo — cero puertos abiertos, enrutamiento automático de 4 niveles y SDKs en 5 lenguajes.**

</div>

---

## Características clave (`v3.4.0`)
- **Cifrado Zero-Trust `RRM1` E2EE:** `X25519` efímero, `RelaySessionGrant` firmado con `Ed25519`, `HKDF-SHA256`, `AES-256-GCM`, relleno por bloques (`256B / 1KB / 4KB / 16KB`) y protección anti-replay estricta.
- **Plataforma Global:** Interfaz en 14 idiomas (incluido árabe RTL), zona horaria local automática, Happy Eyeballs (RFC 8305) y drenaje automático basado en RTT base dinámico.
- **Federación Global de Hubs:** Peering opcional en 1 clic (`redrelay federation join`) sin compartir usuarios, tokens ni claves Redis.

## Cascada automática de 4 niveles

| Nivel | Modo | Latencia objetivo | Timeout / Carrera | Descripción |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Mismo Wi-Fi / hotspot, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), bloques de 14 KB, bloqueo DTLS |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | Carrera RTT paralela entre los 3 mejores relays |
| **Tier 4** | `TIER4_HUB_WSS` | Garantizado | Fallback | Relay TLS WebSocket del Hub Central |

## Inicio rápido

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

Consulta el [`README en inglés`](../../README.md) y [`llms.txt`](../../llms.txt) para la documentación completa.
