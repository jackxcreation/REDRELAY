<div align="center">

**🌐 言語:** [English](../../README.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [العربية](README.ar.md) · **日本語** · [한국어](README.ko.md) · [中文](README.zh.md) · [Русский](README.ru.md) · [Bahasa Indonesia](README.id.md) · [Türkçe](README.tr.md) · [Kiswahili](README.sw.md)

# ⚡ RedRelay (`v3.4.0`) — ゼロトラスト・セルフホスト Edge Redis クラウド

**Android端末、Termux、PC、VPSをポート開放不要・エンドツーエンド暗号化（`RRM1`）・4階層自動ルーティング・5言語SDK対応のRedisクラウドに変えます。**

</div>

---

## 主な機能 (`v3.4.0`)
- **ゼロトラスト `RRM1` E2EE:** エフェメラル `X25519`、`Ed25519` 署名付き `RelaySessionGrant`、`HKDF-SHA256`、`AES-256-GCM`、固定バケットパディング（`256B / 1KB / 4KB / 16KB`）、厳密なリプレイ防止。
- **グローバル対応:** 14言語UI（アラビア語RTL対応）、ローカルタイムゾーン自動表示、Happy Eyeballs (RFC 8305)、動的ベースラインRTT自動ドレイン。
- **グローバルHubフェデレーション:** ワンクリックのオプトイン相互ピアリング（`redrelay federation join`）。ユーザー情報やRedisキーは一切共有しません。

## 4階層接続ウォーターフォール

| 階層 | モード | 目標レイテンシ | タイムアウト / レース | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | 1–5 ms | 250 ms | 同一Wi-Fi / テザリング、`TCP_NODELAY` |
| **Tier 2** | `TIER2_WEBRTC_P2P` | 10–40 ms | 1500 ms | WebRTC DataChannel (`"rrm1"`)、14 KB分割、DTLSロック |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | 15–80 ms | 300 ms | 上位3台のACTIVEリレーで並列RTTレース |
| **Tier 4** | `TIER4_HUB_WSS` | 保証 | フォールバック | Central Hub TLS WebSocket リレー |

## クイックスタート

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

詳細は [`English README`](../../README.md) と [`llms.txt`](../../llms.txt) をご覧ください。
