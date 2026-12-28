<div align="center">

**🌐 भाषा:** [English](../../README.md) · **हिन्दी** · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — ज़ीरो-ट्रस्ट सेल्फ-होस्टेड एज Redis क्लाउड

**किसी भी Android फ़ोन, Termux डिवाइस, PC या VPS को एंड-टू-एंड एन्क्रिप्टेड Redis क्लाउड में बदलें — ज़ीरो ओपन पोर्ट्स, 4-टियर ऑटोमैटिक रूटिंग और 5 भाषाओं के SDKs।**

</div>

---

## मुख्य विशेषताएँ (`v3.4.0`)
- **ज़ीरो-ट्रस्ट `RRM1` E2EE:** अस्थायी `X25519` ECDH, Hub-साइंड `Ed25519` `RelaySessionGrant`, `HKDF-SHA256`, `AES-256-GCM`, ट्रैफ़िक-एनालिसिस पैडिंग (`256B / 1KB / 4KB / 16KB`) और मोनोटोनिक एंटी-रीप्ले।
- **ग्लोबल-फर्स्ट प्लेटफ़ॉर्म:** 14 भाषाओं का UI (अरबी RTL सहित), स्थानीय टाइमज़ोन, Happy Eyeballs (RFC 8305) और डायनेमिक बेसलाइन RTT ऑटो-ड्रेन।
- **ग्लोबल हब फ़ेडरेशन:** 1-क्लिक ऑप्ट-इन पियरिंग (`redrelay federation join`) — बिना कोई यूज़र डेटा या Redis की साझा किए।

## 4-टियर कनेक्शन वॉटरफ़ॉल

| टियर | मोड | लक्ष्य लेटेंसी | टाइमआउट / रेस | विवरण |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | समान Wi-Fi / हॉटस्पॉट, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`), 14 KB चंकिंग, DTLS लॉक |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | टॉप-3 ACTIVE रिले पर पैरेलल RTT रेस |
| **Tier 4** | `TIER4_HUB_WSS` | गारंटीड | फ़ॉलबैक | Central Hub TLS WebSocket रिले |

## त्वरित शुरुआत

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

पूरी जानकारी के लिए [`English README`](../../README.md) और [`llms.txt`](../../llms.txt) देखें।
