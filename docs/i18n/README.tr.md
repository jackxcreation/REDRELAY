<div align="center">

**🌐 Dil:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · **Türkçe** · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — Sıfır Güvenli Kendi Barındırmalı Edge Redis Bulutu

**Herhangi bir Android telefon, Termux cihazı, PC veya VPS'yi uçtan uca şifreli Redis bulutuna dönüştürün — açık port yok, 4 katmanlı otomatik yönlendirme ve 5 dilde SDK.**

</div>

---

## Öne Çıkanlar (`v3.4.0`)
- **Zero-Trust `RRM1` E2EE:** Geçici `X25519`, `Ed25519` imzalı `RelaySessionGrant`, `HKDF-SHA256`, `AES-256-GCM`, sabit paket doldurma (`256B / 1KB / 4KB / 16KB`) ve katı replay koruması.
- **Küresel Platform:** 14 dilde arayüz (Arapça RTL dahil), otomatik yerel saat dilimi, Happy Eyeballs (RFC 8305) ve dinamik RTT tabanlı otomatik boşaltma.
- **Küresel Hub Federasyonu:** Tek tıkla isteğe bağlı eşleştirme (`redrelay federation join`); kullanıcı verisi veya Redis anahtarları paylaşılmaz.

## 4 Katmanlı Bağlantı Akışı

| Katman | Mod | Hedef Gecikme | Zaman Aşımı / Yarış | Açıklama |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | Aynı Wi-Fi / erişim noktası, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), 14 KB parçalama, DTLS kilidi |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | İlk 3 ACTIVE röle arasında paralel RTT yarışı |
| **Tier 4** | `TIER4_HUB_WSS` | Garantili | Yedek | Central Hub TLS WebSocket rölesi |

## Hızlı Başlangıç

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

Tam dokümantasyon için [`English README`](../../README.md) ve [`llms.txt`](../../llms.txt) dosyalarına bakın.
