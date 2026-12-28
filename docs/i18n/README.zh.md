<div align="center">

**🌐 语言：** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · **中文** · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — 零信任自托管边缘 Redis 云

**将任意 Android 手机、Termux 设备、PC 或 VPS 变成端到端加密的 Redis 云 — 无需开放端口，支持 4 层自动路由与 5 语言 SDK。**

</div>

---

## 核心特性 (`v3.4.0`)
- **零信任 `RRM1` E2EE：** 临时 `X25519` 密钥交换、`Ed25519` 签名 `RelaySessionGrant`、`HKDF-SHA256`、`AES-256-GCM`、固定桶填充（`256B / 1KB / 4KB / 16KB`）以及严格单调防重放。
- **全球化平台：** 14 种语言界面（含阿拉伯语 RTL）、自动本地时区、Happy Eyeballs (RFC 8305) 以及基于动态基线 RTT 的自动排空。
- **全球 Hub 联邦（Federation）：** 一键选择加入对等互联（`redrelay federation join`），绝不共享用户数据或 Redis 明文键。

## 4 层自动连接瀑布流

| 层级 | 模式 | 目标延迟 | 超时 / 竞速 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | 同 Wi-Fi / 热点，`TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`)，14 KB 分片，DTLS 指纹锁定 |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | 前 3 个 ACTIVE 中继并行 RTT 竞速 |
| **Tier 4** | `TIER4_HUB_WSS` | 保障 | 回退 | Central Hub TLS WebSocket 中继 |

## 快速开始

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

完整说明请查看 [`English README`](../../README.md) 与 [`llms.txt`](../../llms.txt)。
