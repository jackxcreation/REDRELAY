//! `REDRELAY_URI` parsing and validation.
//!
//! This mirrors the Python SDK (`redrelay-py`) exactly:
//!
//! ```text
//! redrelay://<token>@<host>/<db 0-31>?node=&app=&consistency=strong|fast
//! ```
//!
//! - `redrelay://` and `redrelays://` both normalize to `https://`.
//! - Plain `http://` is only allowed for localhost hosts, unless the URI
//!   carries `insecure=1` (or `insecure=true`), or the caller explicitly
//!   passes `allow_insecure`.
//! - The DB path must be empty (DB 0), `/<db>`, `/db/<db>`, or
//!   `/v1/<node>/db/<db>`, with `db` in `0..=31`. Anything else is an
//!   error instead of silently defaulting to DB 0.
//! - An unknown `consistency` value falls back to `strong`, matching
//!   the Python parser.

use crate::{Error, Result};

/// Default RedRelay Central Hub base URL.
pub const DEFAULT_HUB_URL: &str = "https://redrelay.onrender.com";

/// Parsed components of a RedRelay URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUri {
    /// Base hub URL, e.g. `https://redrelay.onrender.com` (no trailing slash).
    pub base_url: String,
    /// Bearer token from the userinfo part, if present.
    pub token: Option<String>,
    /// Redis logical DB index, `0..=31`.
    pub db: u8,
    /// Optional node id (from `?node=` or a `/v1/<node>/db/<db>` path).
    pub node_id: Option<String>,
    /// App name sent as `X-App-Name` (defaults to `rust`).
    pub app: String,
    /// `strong` or `fast`.
    pub consistency: String,
}

fn invalid(message: &str) -> Error {
    Error {
        status: 0,
        code: "INVALID_URI".to_string(),
        message: message.to_string(),
    }
}

fn is_local_host(hostname: &str) -> bool {
    matches!(
        hostname.trim().to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1" | "[::1]"
    )
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Percent-decode a component. `plus_as_space` matches Python's
/// `parse_qs` behaviour for query strings; userinfo uses plain
/// `unquote`, where `+` stays a literal plus.
pub(crate) fn percent_decode(input: &str, plus_as_space: bool) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                match (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                    (Some(hi), Some(lo)) => {
                        out.push(hi * 16 + lo);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b'+' if plus_as_space => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Percent-encode one URL path segment (used for the node id).
pub(crate) fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    out
}

fn query_value<'a>(query: &'a [(String, String)], key: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
}

/// Parse and validate a RedRelay URI.
///
/// Accepts `redrelay://`, `redrelays://`, `https://`, and (for
/// localhost, or with `insecure=1`) `http://` URIs.
pub fn parse_redrelay_uri(raw_uri: &str) -> Result<ParsedUri> {
    parse_redrelay_uri_with_options(raw_uri, false)
}

/// Like [`parse_redrelay_uri`], with an explicit insecure-http opt-in.
pub fn parse_redrelay_uri_with_options(raw_uri: &str, allow_insecure: bool) -> Result<ParsedUri> {
    let raw = raw_uri.trim();
    if raw.is_empty() {
        return Err(invalid("REDRELAY_URI is empty"));
    }

    let lower = raw.to_ascii_lowercase();
    let (scheme, rest): (&str, &str) = if lower.starts_with("redrelays://") {
        ("https", &raw["redrelays://".len()..])
    } else if lower.starts_with("redrelay://") {
        ("https", &raw["redrelay://".len()..])
    } else if lower.starts_with("https://") {
        ("https", &raw["https://".len()..])
    } else if lower.starts_with("http://") {
        ("http", &raw["http://".len()..])
    } else {
        let scheme = raw.split("://").next().unwrap_or("");
        return Err(invalid(&format!(
            "Unsupported RedRelay URI scheme: {}",
            scheme
        )));
    };

    // Drop any fragment; Python's urlparse ignores it for our fields.
    let rest = rest.split('#').next().unwrap_or("");
    let (before_query, query_string) = match rest.split_once('?') {
        Some((before, query)) => (before, query),
        None => (rest, ""),
    };
    let (authority, path) = match before_query.split_once('/') {
        Some((authority, path)) => (authority, path),
        None => (before_query, ""),
    };

    // Userinfo: token is the password when `user:password@` is used,
    // otherwise the username itself (matching the Python parser).
    let (userinfo, host_port) = match authority.rsplit_once('@') {
        Some((userinfo, host_port)) => (Some(userinfo), host_port),
        None => (None, authority),
    };
    let token = userinfo.and_then(|info| {
        let raw_token = match info.split_once(':') {
            Some((_, password)) if !password.is_empty() => password,
            _ => info.split(':').next().unwrap_or(""),
        };
        let decoded = percent_decode(raw_token, false);
        if decoded.is_empty() {
            None
        } else {
            Some(decoded)
        }
    });

    // Host and optional port, with bracketed IPv6 support.
    let (hostname, port): (String, Option<u16>) = if let Some(stripped) = host_port.strip_prefix('[')
    {
        match stripped.split_once(']') {
            Some((host, tail)) => {
                let port = if tail.is_empty() {
                    None
                } else if let Some(port_str) = tail.strip_prefix(':') {
                    Some(parse_port(port_str)?)
                } else {
                    return Err(invalid("RedRelay URI has an invalid authority"));
                };
                (host.to_ascii_lowercase(), port)
            }
            None => return Err(invalid("RedRelay URI missing hostname")),
        }
    } else {
        match host_port.rsplit_once(':') {
            Some((host, port_str)) if !port_str.is_empty() => {
                (host.to_ascii_lowercase(), Some(parse_port(port_str)?))
            }
            _ => (host_port.to_ascii_lowercase(), None),
        }
    };

    if hostname.is_empty() {
        return Err(invalid("RedRelay URI missing hostname"));
    }

    let query: Vec<(String, String)> = query_string
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((name, value)) => (
                percent_decode(name, true),
                percent_decode(value, true),
            ),
            None => (percent_decode(pair, true), String::new()),
        })
        .collect();

    let insecure_flag = matches!(query_value(&query, "insecure"), Some("1") | Some("true"));
    if scheme == "http" && !is_local_host(&hostname) && !allow_insecure && !insecure_flag {
        return Err(invalid(
            "Insecure http:// is blocked for remote hosts; use redrelay:// or https://",
        ));
    }

    // Strict DB path (see module docs).
    let segments: Vec<&str> = path.split('/').filter(|seg| !seg.is_empty()).collect();
    let mut db: u8 = 0;
    let mut node_from_path: Option<String> = None;
    if !segments.is_empty() {
        let db_segment: &str = if segments.len() == 1 {
            segments[0]
        } else if segments.len() == 2 && segments[0] == "db" {
            segments[1]
        } else if segments.len() == 4 && segments[0] == "v1" && segments[2] == "db" {
            node_from_path = Some(percent_decode(segments[1], false));
            segments[3]
        } else {
            return Err(invalid("Redis DB index must be between 0 and 31"));
        };
        if db_segment.is_empty() || !db_segment.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid("Redis DB index must be between 0 and 31"));
        }
        let parsed_db: u32 = db_segment
            .parse()
            .map_err(|_| invalid("Redis DB index must be between 0 and 31"))?;
        if parsed_db > 31 {
            return Err(invalid("Redis DB index must be between 0 and 31"));
        }
        db = parsed_db as u8;
    }

    let host_fmt = if hostname.contains(':') {
        format!("[{}]", hostname)
    } else {
        hostname
    };
    let base_url = match port {
        Some(port) => format!("{}://{}:{}", scheme, host_fmt, port),
        None => format!("{}://{}", scheme, host_fmt),
    };

    let consistency = match query_value(&query, "consistency") {
        Some(value @ ("strong" | "fast")) => value.to_string(),
        _ => "strong".to_string(),
    };

    let app = match query_value(&query, "app") {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => "rust".to_string(),
    };

    let node_id = match query_value(&query, "node") {
        Some(value) if !value.is_empty() => Some(value.to_string()),
        _ => node_from_path,
    };

    Ok(ParsedUri {
        base_url,
        token,
        db,
        node_id,
        app,
        consistency,
    })
}

fn parse_port(port_str: &str) -> Result<u16> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid("RedRelay URI has an invalid port"));
    }
    let port: u32 = port_str
        .parse()
        .map_err(|_| invalid("RedRelay URI has an invalid port"))?;
    if port == 0 || port > 65535 {
        return Err(invalid("RedRelay URI has an invalid port"));
    }
    Ok(port as u16)
}

/// Mask the token in a RedRelay URI for safe logging.
///
/// Mirrors the Python helper: tokens longer than 12 characters keep
/// their first 8 and last 4 characters, shorter tokens become `***`,
/// and an unparseable URI becomes `redrelay://***`.
pub fn mask_redrelay_uri(raw_uri: &str) -> String {
    match parse_redrelay_uri_with_options(raw_uri, true) {
        Ok(info) => {
            let token = info.token.as_deref().unwrap_or("");
            let masked = if token.chars().count() > 12 {
                let head: String = token.chars().take(8).collect();
                let tail: String = token
                    .chars()
                    .skip(token.chars().count() - 4)
                    .collect();
                format!("{}...{}", head, tail)
            } else {
                "***".to_string()
            };
            let host = info
                .base_url
                .strip_prefix("https://")
                .or_else(|| info.base_url.strip_prefix("http://"))
                .unwrap_or(&info.base_url);
            let query = match &info.node_id {
                Some(node) => format!("?node={}", node),
                None => String::new(),
            };
            format!("redrelay://{}@{}/{}{}", masked, host, info.db, query)
        }
        Err(_) => "redrelay://***".to_string(),
    }
}
