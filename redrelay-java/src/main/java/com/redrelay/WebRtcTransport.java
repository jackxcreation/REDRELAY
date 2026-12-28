package com.redrelay;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

/**
 * WebRTC DataChannel 14 KB SCTP chunking/reassembly + pluggable WebRTC peer interface.
 * Cleanly falls back to Tier 3 / Tier 4 when no external WebRTC peer engine is plugged in.
 */
public final class WebRtcTransport {
    private WebRtcTransport() {}

    public static final String DATA_CHANNEL_LABEL = "rrm1";
    public static final byte CHUNK_MARKER_SINGLE = 0x00;
    public static final byte CHUNK_MARKER_MULTI = 0x01;
    public static final int CHUNK_HEADER_BYTES = 9;
    public static final int MAX_SCTP_MESSAGE_BYTES = 14 * 1024;
    public static final int MAX_CHUNK_PAYLOAD_BYTES = MAX_SCTP_MESSAGE_BYTES - CHUNK_HEADER_BYTES;
    public static final int MAX_REASSEMBLED_BYTES = 4 * 1024 * 1024;
    public static final int MAX_PENDING_ASSEMBLIES = 64;
    public static final long ASSEMBLY_TTL_MS = 5000L;
    public static final int DEFAULT_CONNECT_TIMEOUT_MS = 1500;

    private static final AtomicInteger NEXT_MSG_ID = new AtomicInteger(1);

    public interface PeerAdapter extends AutoCloseable {
        CompletableFuture<Map<String, Object>> createOffer(List<String> stunUrls, String sessionId);
        void applyAnswer(Map<?, ?> answerMsg, String hubPublicKey, String expectedFingerprint);
        void addIceCandidate(Object candidate);
        CompletableFuture<Void> waitForOpen(int timeoutMs);
        void sendFrame(byte[] rawFrame);
        void setOnFrame(Consumer<byte[]> onFrame);
        boolean isOpen();
        @Override
        void close();
    }

    public static List<byte[]> encodeChunkedFrames(byte[] rawFrame, Integer msgIdOverride) {
        List<byte[]> packets = new ArrayList<>();
        if (rawFrame.length + 1 <= MAX_SCTP_MESSAGE_BYTES) {
            byte[] single = new byte[1 + rawFrame.length];
            single[0] = CHUNK_MARKER_SINGLE;
            System.arraycopy(rawFrame, 0, single, 1, rawFrame.length);
            packets.add(single);
            return packets;
        }
        int totalChunks = (rawFrame.length + MAX_CHUNK_PAYLOAD_BYTES - 1) / MAX_CHUNK_PAYLOAD_BYTES;
        if (totalChunks > 65535) throw new IllegalArgumentException("Frame too large for WebRTC chunking");
        int msgId = msgIdOverride != null ? msgIdOverride : NEXT_MSG_ID.incrementAndGet();
        for (int i = 0; i < totalChunks; i++) {
            int start = i * MAX_CHUNK_PAYLOAD_BYTES;
            int end = Math.min(rawFrame.length, start + MAX_CHUNK_PAYLOAD_BYTES);
            int len = end - start;
            byte[] pkt = new byte[CHUNK_HEADER_BYTES + len];
            pkt[0] = CHUNK_MARKER_MULTI;
            ByteBuffer.wrap(pkt, 1, 8).putInt(msgId).putShort((short) i).putShort((short) totalChunks);
            System.arraycopy(rawFrame, start, pkt, CHUNK_HEADER_BYTES, len);
            packets.add(pkt);
        }
        return packets;
    }

    public static final class ChunkReassembler {
        private static final class Entry {
            final int total;
            final byte[][] parts;
            final long createdAt;
            int received = 0;
            int size = 0;

            Entry(int total, long nowMs) {
                this.total = total;
                this.parts = new byte[total][];
                this.createdAt = nowMs;
            }
        }

        private final Map<Integer, Entry> pending = new LinkedHashMap<>();

        private void prune(long nowMs) {
            Iterator<Map.Entry<Integer, Entry>> it = pending.entrySet().iterator();
            while (it.hasNext()) {
                if (nowMs - it.next().getValue().createdAt > ASSEMBLY_TTL_MS) it.remove();
            }
            while (pending.size() >= MAX_PENDING_ASSEMBLIES) {
                Integer oldest = pending.keySet().iterator().next();
                pending.remove(oldest);
            }
        }

        public synchronized byte[] push(byte[] rawPacket, long nowMs) {
            if (rawPacket == null || rawPacket.length == 0) return null;
            if (rawPacket[0] == CHUNK_MARKER_SINGLE) {
                return Arrays.copyOfRange(rawPacket, 1, rawPacket.length);
            }
            if (rawPacket[0] != CHUNK_MARKER_MULTI || rawPacket.length < CHUNK_HEADER_BYTES) {
                throw new IllegalArgumentException("Invalid WebRTC chunk header");
            }
            ByteBuffer bb = ByteBuffer.wrap(rawPacket, 1, 8);
            int msgId = bb.getInt();
            int chunkIdx = bb.getShort() & 0xFFFF;
            int totalChunks = bb.getShort() & 0xFFFF;
            if (totalChunks < 2 || chunkIdx >= totalChunks) {
                throw new IllegalArgumentException("Malformed WebRTC chunk indices");
            }
            byte[] payload = Arrays.copyOfRange(rawPacket, CHUNK_HEADER_BYTES, rawPacket.length);
            Entry ent = pending.get(msgId);
            if (ent == null) {
                prune(nowMs);
                ent = new Entry(totalChunks, nowMs);
                pending.put(msgId, ent);
            } else if (ent.total != totalChunks) {
                pending.remove(msgId);
                throw new IllegalArgumentException("Inconsistent totalChunks");
            }
            if (ent.parts[chunkIdx] == null) {
                ent.size += payload.length;
                if (ent.size > MAX_REASSEMBLED_BYTES) {
                    pending.remove(msgId);
                    throw new IllegalArgumentException("Reassembled WebRTC frame exceeds max size");
                }
                ent.parts[chunkIdx] = payload;
                ent.received++;
            }
            if (ent.received == ent.total) {
                pending.remove(msgId);
                byte[] out = new byte[ent.size];
                int off = 0;
                for (byte[] part : ent.parts) {
                    System.arraycopy(part, 0, out, off, part.length);
                    off += part.length;
                }
                return out;
            }
            return null;
        }

        public byte[] push(byte[] rawPacket) {
            return push(rawPacket, System.currentTimeMillis());
        }

        public synchronized void clear() {
            pending.clear();
        }
    }
}
