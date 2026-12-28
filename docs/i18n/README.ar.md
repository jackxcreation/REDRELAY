<div dir="rtl" align="center">

**🌐 اللغة:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · **العربية** · [日本語](README.ja.md) · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — سحابة Redis طرفية ذاتية الاستضافة بانعدام الثقة

**حوّل أي هاتف Android أو جهاز Termux أو حاسوب أو خادم VPS إلى سحابة Redis مشفّرة من طرف إلى طرف — بدون منافذ مفتوحة، وتوجيه تلقائي من 4 مستويات، وحزم SDK بخمس لغات.**

</div>

<div dir="rtl">

---

## أبرز المزايا (`v3.4.0`)
- **تشفير `RRM1` من طرف إلى طرف:** تبادل مفاتيح `X25519` مؤقت، وتصاريح `Ed25519` قصيرة العمر، و`HKDF-SHA256`، و`AES-256-GCM`، وحشو أحجام الإطارات (`256B / 1KB / 4KB / 16KB`)، ومنع إعادة الإرسال.
- **منصة عالمية:** واجهة بـ 14 لغة (مع دعم كامل لاتجاه RTL للعربية)، وتنسيق المنطقة الزمنية المحلية، وHappy Eyeballs (RFC 8305)، وتصريف تلقائي ديناميكي حسب RTT.
- **اتحاد المراكز العالمي (Federation):** انضمام اختياري بنقرة واحدة (`redrelay federation join`) دون مشاركة بيانات المستخدمين أو مفاتيح Redis.

## مستويات الاتصال الأربعة

| المستوى | الوضع | زمن الاستجابة المستهدف | المهلة | الوصف |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 مللي ثانية | 250 مللي ثانية | نفس شبكة Wi-Fi أو نقطة الاتصال |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 مللي ثانية | 1500 مللي ثانية | قناة بيانات WebRTC (`"rrm1"`) وتقسيم 14 KB |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 مللي ثانية | 300 مللي ثانية | سباق RTT متوازٍ بين أفضل 3 مرحّلات |
| **Tier 4** | `TIER4_HUB_WSS` | مضمون | احتياطي | مرحّل Central Hub عبر TLS WebSocket |

## البدء السريع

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

راجع [`README.md`](../../README.md) و[`llms.txt`](../../llms.txt) لمزيد من التفاصيل.

</div>
