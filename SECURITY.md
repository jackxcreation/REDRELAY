# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `3.4.x` (Current Release) | Supported (active security & conformance updates) |
| `< 3.4.0` | Unsupported — please upgrade to `v3.4.0` |

## Zero-Trust `RRM1` Security Architecture (`v3.4.0`)

- **End-to-End Encryption:** Client SDKs and Edge Nodes perform ephemeral `X25519` ECDH key exchange authenticated by short-lived Hub `Ed25519` session grants (`RelaySessionGrant`), deriving directional `AES-256-GCM` keys via `HKDF-SHA256` with strict monotonic anti-replay `seqNo` verification and traffic-analysis bucket padding.
- **Anti-MITM WebRTC P2P:** `v3.4.0` binds peer DTLS fingerprints directly into the Hub-signed envelope before any `RRM1` frames cross the DataChannel.
- **Stateless Untrusted Regional Relays:** Community and Federated relays only forward opaque `routeId` binary frames with zero visibility into Redis keys, values, DB indices, tokens, or account identities. Integrity violations trigger automatic quarantine and sub-500ms session migration.
- **Founder Admin Vault:** Elevated founder routes require RAM-only short-lived `X-Vault-Token` credentials with lockout protection (`ADMIN_VAULT_SECRET` is never bundled in client code or mobile APKs).

## Reporting a Vulnerability

**Do NOT open public GitHub issues or pull requests for security vulnerabilities.**

Please report security issues privately via:
1. GitHub's **Security -> Report a vulnerability** private advisory workflow, or
2. Private support submission at https://redrelay.onrender.com/support

Include clear reproduction steps, affected component (`central-hub`, `redrelay`, SDK, or `android-app`), and version (`3.4.0`). We coordinate responsible disclosure and acknowledge reporters after remediation is verified.
