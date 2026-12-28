//! RedRelay Rust SDK (BETA).
//!
//! A small synchronous HTTP client for the RedRelay Central Hub,
//! mirroring the wire protocol of the Python SDK (`redrelay-py`)
//! exactly:
//!
//! - URI: `redrelay://<token>@<host>/<db 0-31>?node=&app=&consistency=strong|fast`
//! - `POST {base}/db/{db}` (or `{base}/v1/{node}/db/{db}`) with a JSON
//!   array of command arguments as the body; pipelines post an array
//!   of arrays to `.../pipeline`.
//! - Responses are `{ "ok": true, "result": ... }` for a single
//!   command and `{ "ok": true, "results": [...] }` for a pipeline.
//!   Errors are `{ "error": "...", "code": "..." }` and surface as
//!   the typed [`Error`].
//! - Requests are **never blindly retried**: a command may already
//!   have reached the hub when a connection fails, so the failure is
//!   reported to the caller instead of being replayed.
//!
//! Direct dependencies are only `ureq` (with its `json` and `tls`
//! features) and `serde_json`; `ureq` brings its own transitive
//! dependencies for HTTP/TLS.
//!
//! # Quickstart
//!
//! ```no_run
//! use redrelay::Client;
//! use serde_json::json;
//!
//! fn main() -> Result<(), Box<dyn std::error::Error>> {
//!     // Reads REDRELAY_URI from the environment.
//!     let client = Client::from_env()?;
//!     println!("{:?}", client.ping()?);
//!     client.set("hello", "world")?;
//!     println!("{:?}", client.get("hello")?);
//!     println!("{:?}", client.cmd(&[json!("INCR"), json!("counter")])?);
//!     Ok(())
//! }
//! ```

pub mod async_client;
pub mod mesh_client;
pub mod mesh_crypto;
pub mod uri;
pub mod webrtc_transport;

pub use async_client::{AsyncClient, AsyncClientOptions};
pub use mesh_client::{MeshClient, MeshConfig};
pub use uri::{
    mask_redrelay_uri, parse_redrelay_uri, parse_redrelay_uri_with_options, ParsedUri,
    DEFAULT_HUB_URL,
};

use serde_json::{json, Map, Value};
use std::fmt;
use std::sync::Mutex;
use std::time::Duration;
use uri::percent_encode_segment;

/// SDK version, also sent in the `User-Agent` header.
pub const VERSION: &str = "3.4.0";

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_TIMEOUT: Duration = Duration::from_secs(30);

/// Typed RedRelay error.
///
/// `status` is the HTTP status code (`0` for local validation errors,
/// `503` for network failures), `code` is the machine-readable error
/// code from the hub (or a local code such as `INVALID_URI`), and
/// `message` is the human-readable detail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl Error {
    fn new(status: u16, code: &str, message: String) -> Self {
        Error {
            status,
            code: code.to_string(),
            message,
        }
    }

    fn local(code: &str, message: &str) -> Self {
        Error::new(0, code, message.to_string())
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{} {}] {}", self.status, self.code, self.message)
    }
}

impl std::error::Error for Error {}

/// Result type returned by every SDK call.
pub type Result<T> = std::result::Result<T, Error>;

/// Per-call options for [`Client::cmd_with`] and pipelines.
#[derive(Debug, Clone, Default)]
pub struct CmdOptions {
    /// Override the client's consistency (`strong` or `fast`) for one call.
    pub consistency: Option<String>,
    /// Optional idempotency key, sent as `X-Idempotency-Key`.
    pub idempotency_key: Option<String>,
}

/// Options for [`Client::set_with_options`], mirroring the Python
/// `set(key, value, ex=..., px=..., nx=..., xx=...)` helper.
#[derive(Debug, Clone, Copy, Default)]
pub struct SetOptions {
    /// Expire after this many seconds (`EX`).
    pub ex: Option<u64>,
    /// Expire after this many milliseconds (`PX`).
    pub px: Option<u64>,
    /// Only set if the key does not exist (`NX`).
    pub nx: bool,
    /// Only set if the key already exists (`XX`).
    pub xx: bool,
}

/// Synchronous RedRelay client.
///
/// One client targets one DB (and optionally one node) on one hub.
/// Create it from a URI with [`Client::new`], from the
/// `REDRELAY_URI` environment variable with [`Client::from_env`], or
/// from a bare token against the default hub with
/// [`Client::with_token`].
pub struct Client {
    base_url: String,
    bootstrap_hub_urls: Vec<String>,
    hub_index: Mutex<usize>,
    token: String,
    db: u8,
    node_id: Option<String>,
    app: String,
    consistency: String,
    timeout: Duration,
    agent: ureq::Agent,
    retry_on_rate_limit: bool,
    max_rate_limit_retries: usize,
    rate_limit_base_ms: u64,
    rate_limit_max_ms: u64,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print the token.
        f.debug_struct("Client")
            .field("base_url", &self.base_url)
            .field("token", &"***")
            .field("db", &self.db)
            .field("node_id", &self.node_id)
            .field("app", &self.app)
            .field("consistency", &self.consistency)
            .field("timeout", &self.timeout)
            .finish()
    }
}

fn clamp_timeout(timeout: Duration) -> Duration {
    timeout.clamp(MIN_TIMEOUT, MAX_TIMEOUT)
}

fn build_agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(timeout).build()
}

impl Client {
    /// Create a client from a RedRelay URI, e.g.
    /// `redrelay://<token>@redrelay.onrender.com/0?app=my-app`.
    pub fn new(uri: &str) -> Result<Self> {
        Self::from_parsed(parse_redrelay_uri(uri)?)
    }

    /// Like [`Client::new`], with an explicit insecure-http opt-in for
    /// remote `http://` hubs (localhost http is always allowed).
    pub fn new_allow_insecure(uri: &str, allow_insecure: bool) -> Result<Self> {
        Self::from_parsed(parse_redrelay_uri_with_options(uri, allow_insecure)?)
    }

    /// Create a client from the `REDRELAY_URI` environment variable.
    pub fn from_env() -> Result<Self> {
        match std::env::var("REDRELAY_URI") {
            Ok(uri) if !uri.trim().is_empty() => Self::new(&uri),
            _ => Err(Error::local(
                "MISSING_URI",
                "RedRelay: set the REDRELAY_URI env var or pass a redrelay:// URI",
            )),
        }
    }

    /// Create a client from a bare token against the default hub
    /// (`https://redrelay.onrender.com`), DB 0.
    pub fn with_token(token: &str) -> Result<Self> {
        let token = token.trim();
        if token.is_empty() {
            return Err(Error::local(
                "MISSING_TOKEN",
                "RedRelay: provide a non-empty token",
            ));
        }
        let base = DEFAULT_HUB_URL.to_string();
        Ok(Client {
            bootstrap_hub_urls: vec![base.clone()],
            hub_index: Mutex::new(0),
            base_url: base,
            token: token.to_string(),
            db: 0,
            node_id: None,
            app: "rust".to_string(),
            consistency: "strong".to_string(),
            timeout: DEFAULT_TIMEOUT,
            agent: build_agent(DEFAULT_TIMEOUT),
            retry_on_rate_limit: true,
            max_rate_limit_retries: 3,
            rate_limit_base_ms: 75,
            rate_limit_max_ms: 2000,
        })
    }

    fn from_parsed(parsed: ParsedUri) -> Result<Self> {
        let token = match parsed.token {
            Some(token) if !token.trim().is_empty() => token.trim().to_string(),
            _ => {
                return Err(Error::local(
                    "MISSING_TOKEN",
                    "RedRelay: provide REDRELAY_URI env var or uri='redrelay://<token>@...'",
                ))
            }
        };
        let base = parsed.base_url.trim_end_matches('/').to_string();
        Ok(Client {
            bootstrap_hub_urls: vec![base.clone()],
            hub_index: Mutex::new(0),
            base_url: base,
            token,
            db: parsed.db,
            node_id: parsed.node_id,
            // Python truncates the app name to 24 characters.
            app: parsed.app.chars().take(24).collect(),
            consistency: parsed.consistency,
            timeout: DEFAULT_TIMEOUT,
            agent: build_agent(DEFAULT_TIMEOUT),
            retry_on_rate_limit: true,
            max_rate_limit_retries: 3,
            rate_limit_base_ms: 75,
            rate_limit_max_ms: 2000,
        })
    }

    /// Configure backup Main Hub URLs rotated on connection failure.
    pub fn bootstrap_hub_urls(mut self, urls: &[&str]) -> Self {
        let mut out = vec![self.base_url.clone()];
        for u in urls {
            let clean = u.trim().trim_end_matches('/').to_string();
            if !clean.is_empty() && !out.contains(&clean) {
                out.push(clean);
            }
        }
        self.bootstrap_hub_urls = out;
        self
    }

    /// Control jittered exponential backoff on HTTP 429 Token rate limit responses.
    pub fn retry_on_rate_limit(mut self, enabled: bool, max_retries: usize) -> Self {
        self.retry_on_rate_limit = enabled;
        self.max_rate_limit_retries = max_retries.min(10);
        self
    }

    /// Customize 429 jittered backoff base/max milliseconds (minimum 50ms base).
    pub fn rate_limit_backoff(mut self, base_ms: u64, max_ms: u64) -> Self {
        self.rate_limit_base_ms = base_ms.max(50);
        self.rate_limit_max_ms = max_ms.max(200);
        self
    }

    /// Active transport tier reported by the sync client ("TIER4_HUB_HTTPS").
    pub fn active_transport_tier(&self) -> &'static str {
        "TIER4_HUB_HTTPS"
    }

    /// Set the request timeout (clamped to 0.5s..=30s, like the
    /// Python SDK) and return the client for chaining.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.set_timeout(timeout);
        self
    }

    /// Set the request timeout in place (clamped to 0.5s..=30s).
    pub fn set_timeout(&mut self, timeout: Duration) {
        self.timeout = clamp_timeout(timeout);
        self.agent = build_agent(self.timeout);
    }

    /// Base hub URL this client posts to.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Redis logical DB index (`0..=31`).
    pub fn db(&self) -> u8 {
        self.db
    }

    /// Node id, if one was selected.
    pub fn node_id(&self) -> Option<&str> {
        self.node_id.as_deref()
    }

    /// App name sent as `X-App-Name`.
    pub fn app(&self) -> &str {
        &self.app
    }

    /// Default consistency (`strong` or `fast`).
    pub fn consistency(&self) -> &str {
        &self.consistency
    }

    /// Current request timeout.
    pub fn timeout_value(&self) -> Duration {
        self.timeout
    }

    fn current_base_url(&self) -> String {
        let idx = *self.hub_index.lock().unwrap();
        self.bootstrap_hub_urls
            .get(idx % self.bootstrap_hub_urls.len())
            .cloned()
            .unwrap_or_else(|| self.base_url.clone())
    }

    fn rotate_hub_url(&self) {
        if self.bootstrap_hub_urls.len() > 1 {
            let mut idx = self.hub_index.lock().unwrap();
            *idx = (*idx + 1) % self.bootstrap_hub_urls.len();
        }
    }

    fn endpoint(&self, suffix: &str) -> String {
        let base = self.current_base_url();
        match &self.node_id {
            Some(node) => format!(
                "{}/v1/{}/db/{}{}",
                base,
                percent_encode_segment(node),
                self.db,
                suffix
            ),
            None => format!("{}/db/{}{}", base, self.db, suffix),
        }
    }

    /// POST one JSON payload with optional 429 Token rate-limit jittered backoff
    /// (never retrying backpressure 429s or transport failures after send).
    fn post(
        &self,
        suffix: &str,
        payload: Value,
        options: &CmdOptions,
        atomic: Option<bool>,
    ) -> Result<Value> {
        let mut attempt = 0usize;
        loop {
            match self.post_once(suffix, payload.clone(), options, atomic) {
                Ok(v) => return Ok(v),
                Err(e)
                    if self.retry_on_rate_limit
                        && attempt < self.max_rate_limit_retries
                        && e.status == 429
                        && e.message.to_ascii_lowercase().contains("rate limit") =>
                {
                    let spread = 300u64.saturating_sub(self.rate_limit_base_ms).max(1);
                    let jitter = self.rate_limit_base_ms + (rand::random::<u64>() % (spread + 1));
                    let delay_ms = (jitter << attempt).min(self.rate_limit_max_ms);
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(delay_ms));
                }
                Err(e) => return Err(e),
            }
        }
    }

    fn post_once(
        &self,
        suffix: &str,
        payload: Value,
        options: &CmdOptions,
        atomic: Option<bool>,
    ) -> Result<Value> {
        let consistency = options
            .consistency
            .as_deref()
            .unwrap_or(&self.consistency);
        let mut request = self
            .agent
            .post(&self.endpoint(suffix))
            .set("Authorization", &format!("Bearer {}", self.token))
            .set("Content-Type", "application/json")
            .set("User-Agent", &format!("redrelay-rust/{}", VERSION))
            .set("X-App-Name", &self.app)
            .set("X-RedRelay-Consistency", consistency)
            .set("X-Timeout-Ms", &self.timeout.as_millis().to_string());
        if let Some(atomic) = atomic {
            request = request.set("X-Redis-Atomic", if atomic { "true" } else { "false" });
        }
        if let Some(key) = &options.idempotency_key {
            request = request.set("X-Idempotency-Key", key);
        }

        match request.send_json(payload) {
            Ok(response) => {
                let status = response.status();
                let data: Value = response.into_json().map_err(|_| {
                    Error::new(
                        status,
                        "INVALID_RESPONSE",
                        format!(
                            "Invalid response from RedRelay hub (HTTP {}): non-JSON body",
                            status
                        ),
                    )
                })?;
                Self::check_ok(status, data)
            }
            Err(ureq::Error::Status(status, response)) => {
                // Hub error body: { "error": "...", "code": "..." }.
                match response.into_json::<Value>() {
                    Ok(data) => Err(Self::error_from_body(status, &data)),
                    Err(_) => Err(Error::new(
                        status,
                        &format!("HTTP_{}", status),
                        format!("HTTP {}", status),
                    )),
                }
            }
            Err(ureq::Error::Transport(transport)) => {
                self.rotate_hub_url();
                Err(Error::new(
                    503,
                    "NETWORK_ERROR",
                    format!("Connection failed: {}", transport),
                ))
            }
        }
    }

    fn check_ok(status: u16, data: Value) -> Result<Value> {
        if !data.is_object() {
            return Err(Error::new(
                status,
                "INVALID_RESPONSE",
                format!(
                    "Invalid response from RedRelay hub (HTTP {}): expected JSON object",
                    status
                ),
            ));
        }
        if data.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(Self::error_from_body(status, &data));
        }
        Ok(data)
    }

    fn error_from_body(status: u16, data: &Value) -> Error {
        let message = data
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("HTTP {}", status));
        let code = data
            .get("code")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("HTTP_{}", status));
        Error {
            status,
            code,
            message,
        }
    }

    /// Run one Redis command, e.g. `cmd(&[json!("GET"), json!("key")])`.
    pub fn cmd(&self, args: &[Value]) -> Result<Value> {
        self.cmd_with(args, &CmdOptions::default())
    }

    /// Run one Redis command with per-call options (consistency
    /// override and/or idempotency key).
    pub fn cmd_with(&self, args: &[Value], options: &CmdOptions) -> Result<Value> {
        if args.is_empty() {
            return Err(Error::local(
                "INVALID_COMMAND",
                "cmd() requires at least a command name",
            ));
        }
        let data = self.post("", Value::Array(args.to_vec()), options, None)?;
        Ok(data.get("result").cloned().unwrap_or(Value::Null))
    }

    /// Run several commands in one pipeline request (non-atomic).
    pub fn pipeline(&self, commands: &[Vec<Value>]) -> Result<Vec<Value>> {
        self.pipeline_with(commands, false, &CmdOptions::default())
    }

    /// Run several commands atomically (`X-Redis-Atomic: true`),
    /// mirroring the Python `multi()`.
    pub fn multi(&self, commands: &[Vec<Value>]) -> Result<Vec<Value>> {
        self.pipeline_with(commands, true, &CmdOptions::default())
    }

    /// Pipeline with an explicit atomic flag and per-call options.
    pub fn pipeline_with(
        &self,
        commands: &[Vec<Value>],
        atomic: bool,
        options: &CmdOptions,
    ) -> Result<Vec<Value>> {
        if commands.is_empty() || commands.iter().any(|command| command.is_empty()) {
            return Err(Error::local(
                "INVALID_COMMAND",
                "pipeline() requires at least one non-empty command",
            ));
        }
        let payload = Value::Array(
            commands
                .iter()
                .map(|command| Value::Array(command.clone()))
                .collect(),
        );
        let data = self.post("/pipeline", payload, options, Some(atomic))?;
        match data.get("results") {
            Some(Value::Array(results)) => Ok(results.clone()),
            _ => Ok(Vec::new()),
        }
    }

    // ---- Helpers mirroring the Python SDK ----

    fn int_result(&self, args: &[Value]) -> Result<i64> {
        let value = self.cmd(args)?;
        match &value {
            Value::Number(number) => number.as_i64().ok_or_else(|| {
                Error::new(0, "INVALID_RESPONSE", format!("expected integer, got {}", value))
            }),
            Value::String(text) => text.parse::<i64>().map_err(|_| {
                Error::new(0, "INVALID_RESPONSE", format!("expected integer, got {}", value))
            }),
            _ => Err(Error::new(
                0,
                "INVALID_RESPONSE",
                format!("expected integer, got {}", value),
            )),
        }
    }

    fn str_args(command: &str, rest: &[&str]) -> Vec<Value> {
        let mut args = Vec::with_capacity(rest.len() + 1);
        args.push(json!(command));
        args.extend(rest.iter().map(|value| json!(value)));
        args
    }

    fn require_non_empty(values: &[&str], message: &str) -> Result<()> {
        if values.is_empty() {
            Err(Error::local("INVALID_COMMAND", message))
        } else {
            Ok(())
        }
    }

    /// `PING`
    pub fn ping(&self) -> Result<Value> {
        self.cmd(&[json!("PING")])
    }

    /// `GET key`
    pub fn get(&self, key: &str) -> Result<Value> {
        self.cmd(&Self::str_args("GET", &[key]))
    }

    /// `SET key value`
    pub fn set(&self, key: &str, value: &str) -> Result<Value> {
        self.set_with_options(key, value, SetOptions::default())
    }

    /// `SET key value [EX seconds] [PX ms] [NX|XX]`
    pub fn set_with_options(&self, key: &str, value: &str, options: SetOptions) -> Result<Value> {
        if options.nx && options.xx {
            return Err(Error::local(
                "INVALID_COMMAND",
                "set() nx and xx are mutually exclusive",
            ));
        }
        if options.ex.is_some() && options.px.is_some() {
            return Err(Error::local(
                "INVALID_COMMAND",
                "set() ex and px are mutually exclusive",
            ));
        }
        if options.ex == Some(0) || options.px == Some(0) {
            return Err(Error::local(
                "INVALID_COMMAND",
                "set() ex/px must be a positive integer",
            ));
        }
        let mut args = Self::str_args("SET", &[key, value]);
        if let Some(ex) = options.ex {
            args.push(json!("EX"));
            args.push(json!(ex));
        }
        if let Some(px) = options.px {
            args.push(json!("PX"));
            args.push(json!(px));
        }
        if options.nx {
            args.push(json!("NX"));
        }
        if options.xx {
            args.push(json!("XX"));
        }
        self.cmd(&args)
    }

    /// `DEL key [key ...]`
    pub fn del(&self, keys: &[&str]) -> Result<i64> {
        Self::require_non_empty(keys, "del() requires at least one key")?;
        self.int_result(&Self::str_args("DEL", keys))
    }

    /// Alias for [`Client::del`], matching the Python `delete()`.
    pub fn delete(&self, keys: &[&str]) -> Result<i64> {
        self.del(keys)
    }

    /// `EXISTS key [key ...]`
    pub fn exists(&self, keys: &[&str]) -> Result<i64> {
        Self::require_non_empty(keys, "exists() requires at least one key")?;
        self.int_result(&Self::str_args("EXISTS", keys))
    }

    /// `EXPIRE key seconds`
    pub fn expire(&self, key: &str, seconds: i64) -> Result<i64> {
        self.int_result(&[json!("EXPIRE"), json!(key), json!(seconds)])
    }

    /// `TTL key`
    pub fn ttl(&self, key: &str) -> Result<i64> {
        self.int_result(&Self::str_args("TTL", &[key]))
    }

    /// `INCR key`
    pub fn incr(&self, key: &str) -> Result<i64> {
        self.int_result(&Self::str_args("INCR", &[key]))
    }

    /// `INCRBY key amount`
    pub fn incrby(&self, key: &str, amount: i64) -> Result<i64> {
        self.int_result(&[json!("INCRBY"), json!(key), json!(amount)])
    }

    /// `DECR key`
    pub fn decr(&self, key: &str) -> Result<i64> {
        self.int_result(&Self::str_args("DECR", &[key]))
    }

    /// `MGET key [key ...]`
    pub fn mget(&self, keys: &[&str]) -> Result<Value> {
        Self::require_non_empty(keys, "mget() requires at least one key")?;
        self.cmd(&Self::str_args("MGET", keys))
    }

    /// `MSET key value [key value ...]`
    pub fn mset(&self, pairs: &[(&str, &str)]) -> Result<Value> {
        if pairs.is_empty() {
            return Err(Error::local(
                "INVALID_COMMAND",
                "mset() requires at least one key-value pair",
            ));
        }
        let mut args = vec![json!("MSET")];
        for (key, value) in pairs {
            args.push(json!(key));
            args.push(json!(value));
        }
        self.cmd(&args)
    }

    /// `HSET key field value`
    pub fn hset(&self, key: &str, field: &str, value: &str) -> Result<i64> {
        self.int_result(&Self::str_args("HSET", &[key, field, value]))
    }

    /// `HGET key field`
    pub fn hget(&self, key: &str, field: &str) -> Result<Value> {
        self.cmd(&Self::str_args("HGET", &[key, field]))
    }

    /// `HGETALL key` - a flat `[field, value, ...]` reply is folded
    /// into a JSON object, matching the Python helper.
    pub fn hgetall(&self, key: &str) -> Result<Value> {
        let result = self.cmd(&Self::str_args("HGETALL", &[key]))?;
        match result {
            Value::Array(items) => {
                let mut object = Map::new();
                let mut index = 0;
                while index < items.len() {
                    let field = match &items[index] {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    };
                    let value = items.get(index + 1).cloned().unwrap_or(Value::Null);
                    object.insert(field, value);
                    index += 2;
                }
                Ok(Value::Object(object))
            }
            other => Ok(other),
        }
    }

    /// `LPUSH key value [value ...]`
    pub fn lpush(&self, key: &str, values: &[&str]) -> Result<i64> {
        Self::require_non_empty(values, "lpush() requires at least one value")?;
        let mut rest = vec![key];
        rest.extend_from_slice(values);
        self.int_result(&Self::str_args("LPUSH", &rest))
    }

    /// `RPUSH key value [value ...]`
    pub fn rpush(&self, key: &str, values: &[&str]) -> Result<i64> {
        Self::require_non_empty(values, "rpush() requires at least one value")?;
        let mut rest = vec![key];
        rest.extend_from_slice(values);
        self.int_result(&Self::str_args("RPUSH", &rest))
    }

    /// `LRANGE key start stop`
    pub fn lrange(&self, key: &str, start: i64, stop: i64) -> Result<Value> {
        self.cmd(&[json!("LRANGE"), json!(key), json!(start), json!(stop)])
    }

    /// `SADD key member [member ...]`
    pub fn sadd(&self, key: &str, members: &[&str]) -> Result<i64> {
        Self::require_non_empty(members, "sadd() requires at least one member")?;
        let mut rest = vec![key];
        rest.extend_from_slice(members);
        self.int_result(&Self::str_args("SADD", &rest))
    }

    /// `SMEMBERS key`
    pub fn smembers(&self, key: &str) -> Result<Value> {
        self.cmd(&Self::str_args("SMEMBERS", &[key]))
    }

    /// `ZADD key score member`
    pub fn zadd(&self, key: &str, score: f64, member: &str) -> Result<i64> {
        if !score.is_finite() {
            return Err(Error::local(
                "INVALID_COMMAND",
                "zadd() score must be a finite number",
            ));
        }
        self.int_result(&[json!("ZADD"), json!(key), json!(score), json!(member)])
    }

    /// `ZRANGE key start stop [WITHSCORES]`
    pub fn zrange(&self, key: &str, start: i64, stop: i64, withscores: bool) -> Result<Value> {
        let mut args = vec![json!("ZRANGE"), json!(key), json!(start), json!(stop)];
        if withscores {
            args.push(json!("WITHSCORES"));
        }
        self.cmd(&args)
    }

    /// `PUBLISH channel message`
    pub fn publish(&self, channel: &str, message: &str) -> Result<i64> {
        self.int_result(&Self::str_args("PUBLISH", &[channel, message]))
    }

    /// `HDEL key field [field ...]`
    pub fn hdel(&self, key: &str, fields: &[&str]) -> Result<i64> {
        Self::require_non_empty(fields, "hdel() requires at least one field")?;
        let mut rest = vec![key];
        rest.extend_from_slice(fields);
        self.int_result(&Self::str_args("HDEL", &rest))
    }

    /// `LPOP key`
    pub fn lpop(&self, key: &str) -> Result<Value> {
        self.cmd(&Self::str_args("LPOP", &[key]))
    }

    /// `RPOP key`
    pub fn rpop(&self, key: &str) -> Result<Value> {
        self.cmd(&Self::str_args("RPOP", &[key]))
    }

    /// `SREM key member [member ...]`
    pub fn srem(&self, key: &str, members: &[&str]) -> Result<i64> {
        Self::require_non_empty(members, "srem() requires at least one member")?;
        let mut rest = vec![key];
        rest.extend_from_slice(members);
        self.int_result(&Self::str_args("SREM", &rest))
    }

    /// `KEYS pattern`
    pub fn keys(&self, pattern: &str) -> Result<Value> {
        let pat = if pattern.is_empty() { "*" } else { pattern };
        self.cmd(&[json!("KEYS"), json!(pat)])
    }

    /// `SCAN cursor [MATCH pattern] [COUNT count]`
    pub fn scan(&self, cursor: u64, match_pat: Option<&str>, count: Option<u64>) -> Result<Value> {
        let mut args = vec![json!("SCAN"), json!(cursor)];
        if let Some(m) = match_pat {
            if !m.is_empty() {
                args.push(json!("MATCH"));
                args.push(json!(m));
            }
        }
        if let Some(c) = count {
            if c > 0 {
                args.push(json!("COUNT"));
                args.push(json!(c));
            }
        }
        self.cmd(&args)
    }

    /// `SUBSCRIBE channel [channel ...]`
    pub fn subscribe(&self, channels: &[&str]) -> Result<Value> {
        Self::require_non_empty(channels, "subscribe() requires at least one channel")?;
        self.cmd(&Self::str_args("SUBSCRIBE", channels))
    }

    /// `DBSIZE`
    pub fn dbsize(&self) -> Result<i64> {
        self.int_result(&[json!("DBSIZE")])
    }

    /// `FLUSHDB`
    pub fn flushdb(&self) -> Result<Value> {
        self.cmd(&[json!("FLUSHDB")])
    }

    /// `INFO [section]`
    pub fn info(&self, section: Option<&str>) -> Result<Value> {
        match section {
            Some(s) if !s.trim().is_empty() => self.cmd(&[json!("INFO"), json!(s)]),
            _ => self.cmd(&[json!("INFO")]),
        }
    }
}
