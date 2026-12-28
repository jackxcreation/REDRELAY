//! WebRTC DataChannel 14 KB SCTP chunking/reassembly + pluggable Tier-2 peer interface.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const DATA_CHANNEL_LABEL: &str = "rrm1";
pub const CHUNK_MARKER_SINGLE: u8 = 0x00;
pub const CHUNK_MARKER_MULTI: u8 = 0x01;
pub const CHUNK_HEADER_BYTES: usize = 9;
pub const MAX_SCTP_MESSAGE_BYTES: usize = 14 * 1024;
pub const MAX_CHUNK_PAYLOAD_BYTES: usize = MAX_SCTP_MESSAGE_BYTES - CHUNK_HEADER_BYTES;
pub const MAX_REASSEMBLED_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_PENDING_ASSEMBLIES: usize = 64;
pub const ASSEMBLY_TTL: Duration = Duration::from_secs(5);
pub const DEFAULT_WEBRTC_CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
pub const WEBRTC_FEATURE_ENABLED: bool = cfg!(feature = "webrtc");

static NEXT_MSG_ID: AtomicU32 = AtomicU32::new(1);

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait WebRtcPeer: Send + Sync {
    fn create_offer<'a>(
        &'a self,
        stun_urls: &'a [String],
        session_id: &'a str,
    ) -> BoxFuture<'a, Result<serde_json::Value, String>>;

    fn apply_answer<'a>(
        &'a self,
        answer: &'a serde_json::Value,
        hub_public_key: &'a str,
        expected_fingerprint: &'a str,
    ) -> BoxFuture<'a, Result<(), String>>;

    fn wait_for_open<'a>(&'a self, timeout: Duration) -> BoxFuture<'a, Result<(), String>>;
    fn send_frame<'a>(&'a self, frame: &'a [u8]) -> BoxFuture<'a, Result<(), String>>;
    fn set_on_frame(&self, cb: Arc<dyn Fn(Vec<u8>) + Send + Sync>);
    fn is_open(&self) -> bool;
    fn close(&self);
}

pub type WebRtcPeerFactory = Arc<dyn Fn() -> Result<Arc<dyn WebRtcPeer>, String> + Send + Sync>;

pub fn encode_chunked_frames(
    raw_frame: &[u8],
    msg_id_override: Option<u32>,
) -> Result<Vec<Vec<u8>>, String> {
    if raw_frame.len() + 1 <= MAX_SCTP_MESSAGE_BYTES {
        let mut pkt = Vec::with_capacity(1 + raw_frame.len());
        pkt.push(CHUNK_MARKER_SINGLE);
        pkt.extend_from_slice(raw_frame);
        return Ok(vec![pkt]);
    }
    let total_chunks = (raw_frame.len() + MAX_CHUNK_PAYLOAD_BYTES - 1) / MAX_CHUNK_PAYLOAD_BYTES;
    if total_chunks > 65535 {
        return Err("Frame too large for WebRTC SCTP chunking".to_string());
    }
    let msg_id = msg_id_override.unwrap_or_else(|| NEXT_MSG_ID.fetch_add(1, Ordering::Relaxed));
    let mut packets = Vec::with_capacity(total_chunks);
    for i in 0..total_chunks {
        let start = i * MAX_CHUNK_PAYLOAD_BYTES;
        let end = (start + MAX_CHUNK_PAYLOAD_BYTES).min(raw_frame.len());
        let mut pkt = Vec::with_capacity(CHUNK_HEADER_BYTES + (end - start));
        pkt.push(CHUNK_MARKER_MULTI);
        pkt.extend_from_slice(&msg_id.to_be_bytes());
        pkt.extend_from_slice(&(i as u16).to_be_bytes());
        pkt.extend_from_slice(&(total_chunks as u16).to_be_bytes());
        pkt.extend_from_slice(&raw_frame[start..end]);
        packets.push(pkt);
    }
    Ok(packets)
}

struct ChunkEntry {
    total: usize,
    parts: Vec<Option<Vec<u8>>>,
    received: usize,
    size: usize,
    created_at: Instant,
}

#[derive(Default)]
pub struct ChunkReassembler {
    pending: HashMap<u32, ChunkEntry>,
    order: VecDeque<u32>,
}

impl ChunkReassembler {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, raw_packet: &[u8]) -> Result<Option<Vec<u8>>, String> {
        self.push_at(raw_packet, Instant::now())
    }

    pub fn push_at(&mut self, raw_packet: &[u8], now: Instant) -> Result<Option<Vec<u8>>, String> {
        if raw_packet.is_empty() {
            return Ok(None);
        }
        if raw_packet[0] == CHUNK_MARKER_SINGLE {
            return Ok(Some(raw_packet[1..].to_vec()));
        }
        if raw_packet[0] != CHUNK_MARKER_MULTI || raw_packet.len() < CHUNK_HEADER_BYTES {
            return Err("Invalid WebRTC chunk header".to_string());
        }
        let msg_id = u32::from_be_bytes(raw_packet[1..5].try_into().unwrap());
        let chunk_idx = u16::from_be_bytes(raw_packet[5..7].try_into().unwrap()) as usize;
        let total_chunks = u16::from_be_bytes(raw_packet[7..9].try_into().unwrap()) as usize;
        if total_chunks < 2 || chunk_idx >= total_chunks {
            return Err(format!(
                "Malformed WebRTC chunk indices ({}/{})",
                chunk_idx, total_chunks
            ));
        }
        let payload = &raw_packet[CHUNK_HEADER_BYTES..];

        if !self.pending.contains_key(&msg_id) {
            self.prune(now);
            self.pending.insert(
                msg_id,
                ChunkEntry {
                    total: total_chunks,
                    parts: vec![None; total_chunks],
                    received: 0,
                    size: 0,
                    created_at: now,
                },
            );
            self.order.push_back(msg_id);
        }

        let entry = self.pending.get_mut(&msg_id).unwrap();
        if entry.total != total_chunks {
            self.pending.remove(&msg_id);
            return Err("Inconsistent WebRTC totalChunks".to_string());
        }
        if entry.parts[chunk_idx].is_none() {
            entry.size += payload.len();
            if entry.size > MAX_REASSEMBLED_BYTES {
                self.pending.remove(&msg_id);
                return Err("Reassembled WebRTC frame exceeds max size".to_string());
            }
            entry.parts[chunk_idx] = Some(payload.to_vec());
            entry.received += 1;
        }
        if entry.received < entry.total {
            return Ok(None);
        }
        let done = self.pending.remove(&msg_id).unwrap();
        let mut full = Vec::with_capacity(done.size);
        for part in done.parts {
            if let Some(bytes) = part {
                full.extend_from_slice(&bytes);
            }
        }
        Ok(Some(full))
    }

    pub fn clear(&mut self) {
        self.pending.clear();
        self.order.clear();
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&front) = self.order.front() {
            let expired = self
                .pending
                .get(&front)
                .map(|e| now.duration_since(e.created_at) > ASSEMBLY_TTL)
                .unwrap_or(true);
            if !expired && self.pending.len() < MAX_PENDING_ASSEMBLIES {
                break;
            }
            self.order.pop_front();
            self.pending.remove(&front);
        }
    }
}
