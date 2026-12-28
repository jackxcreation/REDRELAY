<div align="center">

**🌐 Язык:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · **Русский** · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Self-Hosted Edge Redis Cloud с нулевым доверием

**Превратите любой смартфон Android, устройство Termux, ПК или VPS в облако Redis со сквозным шифрованием — без открытых портов, с 4-уровневой маршрутизацией и SDK на 5 языках.**

</div>

---

## Ключевые возможности (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE:** Эфемерный `X25519`, подпись `Ed25519` `RelaySessionGrant`, `HKDF-SHA256`, `AES-256-GCM`, фиксированный паддинг (`256B / 1KB / 4KB / 16KB`) и строгая защита от повторов.
- **Глобальная платформа:** 14 языков интерфейса (включая арабский RTL), локальный часовой пояс, Happy Eyeballs (RFC 8305) и динамический авто-дренаж по базовому RTT.
- **Глобальная федерация хабов:** Добровольный пиринг в 1 клик (`redrelay federation join`) без обмена данными пользователей и ключами Redis.

## 4-уровневый каскад подключения

| Уровень | Режим | Целевая задержка | Таймаут / гонка | Описание |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 мс | 250 мс | Общий Wi-Fi / точка доступа, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 мс | 1500 мс | WebRTC DataChannel (`"rrm1"`), фрагментация 14 КБ, DTLS-блокировка |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 мс | 300 мс | Параллельная гонка RTT среди 3 лучших релеев |
| **Tier 4** | `TIER4_HUB_WSS` | Гарантированно | Фоллбэк | TLS WebSocket релей Central Hub |

## Быстрый старт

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

Подробности в [`English README`](../../README.md) и [`llms.txt`](../../llms.txt).
