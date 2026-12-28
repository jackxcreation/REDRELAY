<div align="center">

**🌐 언어:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · **한국어** · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — 제로 트러스트 셀프 호스팅 엣지 Redis 클라우드

**Android 휴대폰, Termux, PC 또는 VPS를 포트 개방 없는 종단 간 암호화 Redis 클라우드로 전환하세요 — 4단계 자동 라우팅 및 5개 언어 SDK 지원.**

</div>

---

## 주요 기능 (`v3.4.0`)
- **제로 트러스트 `RRM1` E2EE:** 임시 `X25519`, `Ed25519` 서명 `RelaySessionGrant`, `HKDF-SHA256`, `AES-256-GCM`, 고정 패딩(`256B / 1KB / 4KB / 16KB`), 엄격한 리플레이 방지.
- **글로벌 플랫폼:** 14개 언어 UI(아랍어 RTL 포함), 현지 시간대 자동 표시, Happy Eyeballs(RFC 8305), 동적 기준 RTT 자동 드레인.
- **글로벌 Hub 연합(Federation):** 원클릭 옵트인 피어링(`redrelay federation join`) — 사용자 데이터나 Redis 키를 전혀 공유하지 않습니다.

## 4단계 연결 워터폴

| 단계 | 모드 | 목표 지연 시간 | 타임아웃 / 레이스 | 설명 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | 동일 Wi-Fi / 핫스팟, `TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel(`"rrm1"`), 14 KB 청킹, DTLS 잠금 |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | 상위 3개 ACTIVE 릴레이 병렬 RTT 레이스 |
| **Tier 4** | `TIER4_HUB_WSS` | 보장됨 | 폴백 | Central Hub TLS WebSocket 릴레이 |

## 빠른 시작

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

자세한 내용은 [`English README`](../../README.md) 및 [`llms.txt`](../../llms.txt)를 참조하세요.
