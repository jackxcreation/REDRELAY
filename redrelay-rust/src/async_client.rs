//! Async Tokio client with 4-tier Zero-Trust RRM1 mesh, bootstrap rotation, and 429 jittered backoff.

use crate::mesh_client::{MeshClient, MeshConfig, MAX_MESH_PIPELINE_CMDS};
use crate::uri::{parse_redrelay_uri_with_options, percent_encode_segment};
use crate::{CmdOptions, Error, Result, SetOptions};
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone, Default)]
pub struct AsyncClientOptions {
    pub allow_insecure: bool,
    pub bootstrap_hub_urls: Vec<String>,
    pub retry_on_rate_limit: Option<bool>,
    pub max_rate_limit_retries: Option<usize>,
    pub rate_limit_base_ms: Option<u64>,
    pub rate_limit_max_ms: Option<u64>,
    pub relay_policy: Option<String>,
    pub region: Option<String>,
    pub country: Option<String>,
    pub continent: Option<String>,
    pub silent: bool,
    pub timeout_ms: Option<u64>,
}

pub struct AsyncClient {
    bootstrap_hub_urls: Vec<String>,
    hub_index: Mutex<usize>,
    token: String,
    db: u8,
    node_id: Option<String>,
    app: String,
    consistency: String,
    timeout: Duration,
    retry_on_rate_limit: bool,
    max_rate_limit_retries: usize,
    rate_limit_base_ms: u64,
    rate_limit_max_ms: u64,
    relay_policy: String,
    region: String,
    country: String,
    continent: String,
    silent: bool,
    mesh: Mutex<Option<Arc<MeshClient>>>,
    active_tier: Mutex<String>,
}

impl AsyncClient {
    pub fn new(uri: &str, opts: AsyncClientOptions) -> Result<Self> {
        let parsed = parse_redrelay_uri_with_options(uri, opts.allow_insecure)?;
        let token = parsed.token.filter(|t| !t.trim().is_empty()).ok_or_else(|| Error {
            status: 0,
            code: "MISSING_TOKEN".to_string(),
            message: "RedRelay: token required".to_string(),
        })?;
        let mut urls = vec![parsed.base_url.trim_end_matches('/').to_string()];
        for u in opts.bootstrap_hub_urls {
            let clean = u.trim().trim_end_matches('/').to_string();
            if !clean.is_empty() && !urls.contains(&clean) {
                urls.push(clean);
            }
        }
        let policy = match opts.relay_policy.as_deref() {
            Some("official_only") => "official_only",
            Some("strict_two_hop") => "strict_two_hop",
            _ => "auto",
        }
        .to_string();
        let timeout_ms = opts.timeout_ms.unwrap_or(5000).clamp(500, 30_000);
        Ok(Self {
            bootstrap_hub_urls: urls,
            hub_index: Mutex::new(0),
            token,
            db: parsed.db,
            node_id: parsed.node_id,
            app: parsed.app.chars().take(24).collect(),
            consistency: parsed.consistency,
            timeout: Duration::from_millis(timeout_ms),
            retry_on_rate_limit: opts.retry_on_rate_limit.unwrap_or(true),
            max_rate_limit_retries: opts.max_rate_limit_retries.unwrap_or(3).min(10),
            rate_limit_base_ms: opts.rate_limit_base_ms.unwrap_or(75).max(50),
            rate_limit_max_ms: opts.rate_limit_max_ms.unwrap_or(2000).max(200),
            relay_policy: policy,
            region: opts.region.unwrap_or_default(),
            country: opts.country.unwrap_or_default(),
            continent: opts.continent.unwrap_or_default(),
            silent: opts.silent,
            mesh: Mutex::new(None),
            active_tier: Mutex::new("TIER4_HUB_HTTPS".to_string()),
        })
    }

    pub fn active_transport_tier(&self) -> String {
        if let Some(mc) = self.mesh.lock().unwrap().as_ref() {
            return mc.active_transport_tier();
        }
        self.active_tier.lock().unwrap().clone()
    }

    pub async fn connect_mesh(&self, rtt_probes: Value) -> Result<Arc<MeshClient>> {
        let base_url = {
            let idx = *self.hub_index.lock().unwrap();
            self.bootstrap_hub_urls[idx % self.bootstrap_hub_urls.len()].clone()
        };
        let mc = MeshClient::new(MeshConfig {
            base_url,
            bootstrap_hub_urls: self.bootstrap_hub_urls.clone(),
            token: self.token.clone(),
            node_id: self.node_id.clone(),
            db: self.db,
            relay_policy: self.relay_policy.clone(),
            region: self.region.clone(),
            country: self.country.clone(),
            continent: self.continent.clone(),
            silent: self.silent,
            probe_relay_fn: None,
            webrtc_factory: None,
        });
        let plan = mc.request_route_plan(rtt_probes).await?;
        mc.connect_with_plan(&plan).await?;
        *self.active_tier.lock().unwrap() = mc.active_transport_tier();
        let old = self.mesh.lock().unwrap().replace(Arc::clone(&mc));
        if let Some(o) = old {
            o.close().await;
        }
        Ok(mc)
    }

    fn current_endpoint(&self, suffix: &str) -> String {
        let idx = *self.hub_index.lock().unwrap();
        let base = &self.bootstrap_hub_urls[idx % self.bootstrap_hub_urls.len()];
        match &self.node_id {
            Some(node) => format!("{}/v1/{}/db/{}{}", base, percent_encode_segment(node), self.db, suffix),
            None => format!("{}/db/{}{}", base, self.db, suffix),
        }
    }

    fn rotate_hub(&self) {
        if self.bootstrap_hub_urls.len() > 1 {
            let mut idx = self.hub_index.lock().unwrap();
            *idx = (*idx + 1) % self.bootstrap_hub_urls.len();
        }
    }

    fn is_token_rate_limit_429(err: &Error) -> bool {
        err.status == 429 && err.message.to_ascii_lowercase().contains("rate limit")
    }

    async fn post_once(&self, suffix: &str, payload: Value, options: &CmdOptions, atomic: Option<bool>) -> Result<Value> {
        let url = self.current_endpoint(suffix);
        let token = self.token.clone();
        let app = self.app.clone();
        let consistency = options.consistency.clone().unwrap_or_else(|| self.consistency.clone());
        let idempotency = options.idempotency_key.clone();
        let to = self.timeout;
        let res = tokio::task::spawn_blocking(move || {
            let agent = ureq::AgentBuilder::new().timeout(to).build();
            let mut req = agent
                .post(&url)
                .set("Authorization", &format!("Bearer {}", token))
                .set("Content-Type", "application/json")
                .set("User-Agent", &format!("redrelay-rust/{}", crate::VERSION))
                .set("X-App-Name", &app)
                .set("X-RedRelay-Consistency", &consistency)
                .set("X-Timeout-Ms", &to.as_millis().to_string());
            if let Some(a) = atomic {
                req = req.set("X-Redis-Atomic", if a { "true" } else { "false" });
            }
            if let Some(k) = &idempotency {
                req = req.set("X-Idempotency-Key", k);
            }
            match req.send_json(payload) {
                Ok(resp) => {
                    let status = resp.status();
                    let v: Value = resp.into_json().map_err(|_| Error {
                        status,
                        code: "INVALID_RESPONSE".to_string(),
                        message: "Non-JSON response".to_string(),
                    })?;
                    if v.get("ok").and_then(Value::as_bool) == Some(true) {
                        Ok(v)
                    } else {
                        Err(Error {
                            status,
                            code: v.get("code").and_then(Value::as_str).unwrap_or("REDRELAY_ERROR").to_string(),
                            message: v.get("error").and_then(Value::as_str).unwrap_or("RedRelay error").to_string(),
                        })
                    }
                }
                Err(ureq::Error::Status(status, resp)) => match resp.into_json::<Value>() {
                    Ok(v) => Err(Error {
                        status,
                        code: v.get("code").and_then(Value::as_str).unwrap_or("HTTP_ERROR").to_string(),
                        message: v.get("error").and_then(Value::as_str).unwrap_or("HTTP error").to_string(),
                    }),
                    Err(_) => Err(Error {
                        status,
                        code: format!("HTTP_{}", status),
                        message: format!("HTTP {}", status),
                    }),
                },
                Err(ureq::Error::Transport(t)) => Err(Error {
                    status: 503,
                    code: "NETWORK_ERROR".to_string(),
                    message: t.to_string(),
                }),
            }
        })
        .await
        .map_err(|e| Error {
            status: 500,
            code: "JOIN_ERROR".to_string(),
            message: e.to_string(),
        })?;
        if let Err(ref e) = res {
            if e.code == "NETWORK_ERROR" {
                self.rotate_hub();
            }
        }
        res
    }

    async fn post(&self, suffix: &str, payload: Value, options: &CmdOptions, atomic: Option<bool>) -> Result<Value> {
        let mut attempt = 0usize;
        loop {
            match self.post_once(suffix, payload.clone(), options, atomic).await {
                Ok(v) => return Ok(v),
                Err(e) if self.retry_on_rate_limit && attempt < self.max_rate_limit_retries && Self::is_token_rate_limit_429(&e) => {
                    let spread = 300u64.saturating_sub(self.rate_limit_base_ms).max(1);
                    let jitter = self.rate_limit_base_ms + (rand::random::<u64>() % (spread + 1));
                    let delay_ms = (jitter << attempt).min(self.rate_limit_max_ms);
                    attempt += 1;
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
                Err(e) => return Err(e),
            }
        }
    }

    pub async fn cmd(&self, args: &[Value]) -> Result<Value> {
        self.cmd_with(args, &CmdOptions::default()).await
    }

    pub async fn cmd_with(&self, args: &[Value], options: &CmdOptions) -> Result<Value> {
        if args.is_empty() {
            return Err(Error { status: 0, code: "INVALID_COMMAND".to_string(), message: "cmd() requires arguments".to_string() });
        }
        let mc = { self.mesh.lock().unwrap().clone() };
        if let Some(m) = mc {
            if options.idempotency_key.is_none() && m.is_active().await {
                if let Ok(res) = m.send_command(args, self.timeout.as_millis() as u64).await {
                    return Ok(res.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
        let data = self.post("", Value::Array(args.to_vec()), options, None).await?;
        Ok(data.get("result").cloned().unwrap_or(Value::Null))
    }

    pub async fn pipeline(&self, commands: &[Vec<Value>], atomic: bool) -> Result<Vec<Value>> {
        if commands.is_empty() || commands.iter().any(Vec::is_empty) {
            return Err(Error { status: 0, code: "INVALID_COMMAND".to_string(), message: "pipeline requires commands".to_string() });
        }
        let mc = { self.mesh.lock().unwrap().clone() };
        if let Some(m) = mc {
            if !atomic && commands.len() <= MAX_MESH_PIPELINE_CMDS && m.is_active().await {
                if let Ok(res) = m.send_pipeline(commands, false, self.timeout.as_millis() as u64).await {
                    if let Some(Value::Array(arr)) = res.get("results") {
                        return Ok(arr.clone());
                    }
                }
            }
        }
        let payload = Value::Array(commands.iter().map(|c| Value::Array(c.clone())).collect());
        let data = self.post("/pipeline", payload, &CmdOptions::default(), Some(atomic)).await?;
        Ok(data.get("results").and_then(Value::as_array).cloned().unwrap_or_default())
    }

    pub async fn ping(&self) -> Result<Value> { self.cmd(&[json!("PING")]).await }
    pub async fn get(&self, key: &str) -> Result<Value> { self.cmd(&[json!("GET"), json!(key)]).await }
    pub async fn set(&self, key: &str, value: &str, options: SetOptions) -> Result<Value> {
        if options.nx && options.xx {
            return Err(Error { status: 0, code: "INVALID_COMMAND".to_string(), message: "set() nx and xx are mutually exclusive".to_string() });
        }
        if options.ex.is_some() && options.px.is_some() {
            return Err(Error { status: 0, code: "INVALID_COMMAND".to_string(), message: "set() ex and px are mutually exclusive".to_string() });
        }
        if options.ex == Some(0) || options.px == Some(0) {
            return Err(Error { status: 0, code: "INVALID_COMMAND".to_string(), message: "set() ex/px must be positive".to_string() });
        }
        let mut args = vec![json!("SET"), json!(key), json!(value)];
        if let Some(ex) = options.ex { args.push(json!("EX")); args.push(json!(ex)); }
        if let Some(px) = options.px { args.push(json!("PX")); args.push(json!(px)); }
        if options.nx { args.push(json!("NX")); }
        if options.xx { args.push(json!("XX")); }
        self.cmd(&args).await
    }
    pub async fn del(&self, keys: &[&str]) -> Result<i64> {
        let mut a = vec![json!("DEL")]; a.extend(keys.iter().map(|k| json!(k)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn exists(&self, keys: &[&str]) -> Result<i64> {
        let mut a = vec![json!("EXISTS")]; a.extend(keys.iter().map(|k| json!(k)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn expire(&self, key: &str, seconds: i64) -> Result<i64> { Ok(self.cmd(&[json!("EXPIRE"), json!(key), json!(seconds)]).await?.as_i64().unwrap_or(0)) }
    pub async fn ttl(&self, key: &str) -> Result<i64> { Ok(self.cmd(&[json!("TTL"), json!(key)]).await?.as_i64().unwrap_or(0)) }
    pub async fn incr(&self, key: &str) -> Result<i64> { Ok(self.cmd(&[json!("INCR"), json!(key)]).await?.as_i64().unwrap_or(0)) }
    pub async fn decr(&self, key: &str) -> Result<i64> { Ok(self.cmd(&[json!("DECR"), json!(key)]).await?.as_i64().unwrap_or(0)) }
    pub async fn mget(&self, keys: &[&str]) -> Result<Value> {
        let mut a = vec![json!("MGET")]; a.extend(keys.iter().map(|k| json!(k)));
        self.cmd(&a).await
    }
    pub async fn mset(&self, pairs: &[(&str, &str)]) -> Result<Value> {
        let mut a = vec![json!("MSET")];
        for (k, v) in pairs { a.push(json!(k)); a.push(json!(v)); }
        self.cmd(&a).await
    }
    pub async fn hget(&self, key: &str, field: &str) -> Result<Value> { self.cmd(&[json!("HGET"), json!(key), json!(field)]).await }
    pub async fn hset(&self, key: &str, field: &str, value: &str) -> Result<i64> { Ok(self.cmd(&[json!("HSET"), json!(key), json!(field), json!(value)]).await?.as_i64().unwrap_or(0)) }
    pub async fn hgetall(&self, key: &str) -> Result<Value> {
        let r = self.cmd(&[json!("HGETALL"), json!(key)]).await?;
        if let Value::Array(items) = r {
            let mut m = Map::new();
            let mut i = 0;
            while i < items.len() {
                let k = items[i].as_str().map(str::to_string).unwrap_or_else(|| items[i].to_string());
                let v = items.get(i + 1).cloned().unwrap_or(Value::Null);
                m.insert(k, v);
                i += 2;
            }
            return Ok(Value::Object(m));
        }
        Ok(r)
    }
    pub async fn hdel(&self, key: &str, fields: &[&str]) -> Result<i64> {
        let mut a = vec![json!("HDEL"), json!(key)]; a.extend(fields.iter().map(|f| json!(f)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn lpush(&self, key: &str, values: &[&str]) -> Result<i64> {
        let mut a = vec![json!("LPUSH"), json!(key)]; a.extend(values.iter().map(|v| json!(v)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn rpush(&self, key: &str, values: &[&str]) -> Result<i64> {
        let mut a = vec![json!("RPUSH"), json!(key)]; a.extend(values.iter().map(|v| json!(v)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn lpop(&self, key: &str) -> Result<Value> { self.cmd(&[json!("LPOP"), json!(key)]).await }
    pub async fn rpop(&self, key: &str) -> Result<Value> { self.cmd(&[json!("RPOP"), json!(key)]).await }
    pub async fn lrange(&self, key: &str, start: i64, stop: i64) -> Result<Value> { self.cmd(&[json!("LRANGE"), json!(key), json!(start), json!(stop)]).await }
    pub async fn sadd(&self, key: &str, members: &[&str]) -> Result<i64> {
        let mut a = vec![json!("SADD"), json!(key)]; a.extend(members.iter().map(|m| json!(m)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn srem(&self, key: &str, members: &[&str]) -> Result<i64> {
        let mut a = vec![json!("SREM"), json!(key)]; a.extend(members.iter().map(|m| json!(m)));
        Ok(self.cmd(&a).await?.as_i64().unwrap_or(0))
    }
    pub async fn smembers(&self, key: &str) -> Result<Value> { self.cmd(&[json!("SMEMBERS"), json!(key)]).await }
    pub async fn zadd(&self, key: &str, score: f64, member: &str) -> Result<i64> { Ok(self.cmd(&[json!("ZADD"), json!(key), json!(score), json!(member)]).await?.as_i64().unwrap_or(0)) }
    pub async fn zrange(&self, key: &str, start: i64, stop: i64, withscores: bool) -> Result<Value> {
        let mut a = vec![json!("ZRANGE"), json!(key), json!(start), json!(stop)];
        if withscores { a.push(json!("WITHSCORES")); }
        self.cmd(&a).await
    }
    pub async fn keys(&self, pattern: &str) -> Result<Value> { self.cmd(&[json!("KEYS"), json!(pattern)]).await }
    pub async fn scan(&self, cursor: u64, match_pat: Option<&str>, count: Option<u64>) -> Result<Value> {
        let mut a = vec![json!("SCAN"), json!(cursor)];
        if let Some(m) = match_pat { if !m.is_empty() { a.push(json!("MATCH")); a.push(json!(m)); } }
        if let Some(c) = count { if c > 0 { a.push(json!("COUNT")); a.push(json!(c)); } }
        self.cmd(&a).await
    }
    pub async fn publish(&self, channel: &str, message: &str) -> Result<i64> { Ok(self.cmd(&[json!("PUBLISH"), json!(channel), json!(message)]).await?.as_i64().unwrap_or(0)) }
    pub async fn subscribe(&self, channels: &[&str]) -> Result<Value> {
        let mut a = vec![json!("SUBSCRIBE")]; a.extend(channels.iter().map(|c| json!(c)));
        self.cmd(&a).await
    }
    pub async fn dbsize(&self) -> Result<i64> { Ok(self.cmd(&[json!("DBSIZE")]).await?.as_i64().unwrap_or(0)) }
    pub async fn flushdb(&self) -> Result<Value> { self.cmd(&[json!("FLUSHDB")]).await }
    pub async fn info(&self, section: Option<&str>) -> Result<Value> {
        match section {
            Some(s) if !s.is_empty() => self.cmd(&[json!("INFO"), json!(s)]).await,
            _ => self.cmd(&[json!("INFO")]).await,
        }
    }
    pub async fn close(&self) {
        let old = self.mesh.lock().unwrap().take();
        if let Some(m) = old {
            m.close().await;
        }
    }
}
