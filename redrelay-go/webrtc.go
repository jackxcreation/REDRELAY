package redrelay

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// WebRTC SCTP chunking constants matching Node.js, Python, Rust, and Java SDKs.
const (
	WebRTCDataChannelLabel      = "rrm1"
	ChunkMarkerSingle           = byte(0x00)
	ChunkMarkerMulti            = byte(0x01)
	ChunkHeaderBytes            = 9
	MaxSCTPMessageBytes         = 14 * 1024
	MaxChunkPayloadBytes        = MaxSCTPMessageBytes - ChunkHeaderBytes
	MaxWebRTCReassembledBytes   = 4 * 1024 * 1024
	MaxPendingWebRTCAssemblies  = 64
	WebRTCAssemblyTTL           = 5 * time.Second
	DefaultWebRTCConnectTimeout = 1500 * time.Millisecond
)

var nextWebRTCMsgID uint32

// WebRTCPeer abstracts a Tier-2 ordered WebRTC DataChannel peer connection.
type WebRTCPeer interface {
	CreateOffer(ctx context.Context, stunURLs []string, sessionID string) (map[string]any, error)
	ApplyAnswer(answer map[string]any, hubPublicKey string, expectedFingerprint string) error
	AddICECandidate(candidate any) error
	WaitForOpen(ctx context.Context, timeout time.Duration) error
	SendFrame(rawFrame []byte) error
	SetOnFrame(cb func([]byte))
	IsOpen() bool
	Close() error
}

// WebRTCFactory creates a WebRTCPeer when Tier-2 P2P is enabled (e.g. via build tag -tags webrtc).
type WebRTCFactory func() (WebRTCPeer, error)

// EncodeChunkedFrames splits an RRM1 wire frame into <= 14 KB SCTP DataChannel packets.
func EncodeChunkedFrames(rawFrame []byte, msgIDOverride *uint32) ([][]byte, error) {
	if len(rawFrame)+1 <= MaxSCTPMessageBytes {
		single := make([]byte, 1+len(rawFrame))
		single[0] = ChunkMarkerSingle
		copy(single[1:], rawFrame)
		return [][]byte{single}, nil
	}
	totalChunks := (len(rawFrame) + MaxChunkPayloadBytes - 1) / MaxChunkPayloadBytes
	if totalChunks > 65535 {
		return nil, errors.New("redrelay: RRM1 frame too large for WebRTC SCTP chunking")
	}
	var msgID uint32
	if msgIDOverride != nil {
		msgID = *msgIDOverride
	} else {
		msgID = atomic.AddUint32(&nextWebRTCMsgID, 1)
	}
	packets := make([][]byte, totalChunks)
	for i := 0; i < totalChunks; i++ {
		start := i * MaxChunkPayloadBytes
		end := start + MaxChunkPayloadBytes
		if end > len(rawFrame) {
			end = len(rawFrame)
		}
		pkt := make([]byte, ChunkHeaderBytes+(end-start))
		pkt[0] = ChunkMarkerMulti
		binary.BigEndian.PutUint32(pkt[1:5], msgID)
		binary.BigEndian.PutUint16(pkt[5:7], uint16(i))
		binary.BigEndian.PutUint16(pkt[7:9], uint16(totalChunks))
		copy(pkt[ChunkHeaderBytes:], rawFrame[start:end])
		packets[i] = pkt
	}
	return packets, nil
}

type chunkAssembly struct {
	total     int
	parts     [][]byte
	received  int
	totalSize int
	createdAt time.Time
}

// ChunkReassembler reassembles <= 14 KB SCTP packets back into whole RRM1 frames.
type ChunkReassembler struct {
	mu      sync.Mutex
	order   []uint32
	pending map[uint32]*chunkAssembly
}

// Push feeds one incoming DataChannel packet and returns the completed RRM1 frame when all chunks arrive.
func (r *ChunkReassembler) Push(rawPacket []byte) ([]byte, error) {
	return r.PushAt(rawPacket, time.Now())
}

// PushAt is Push with an explicit clock for deterministic expiration testing.
func (r *ChunkReassembler) PushAt(rawPacket []byte, now time.Time) ([]byte, error) {
	if len(rawPacket) == 0 {
		return nil, nil
	}
	if rawPacket[0] == ChunkMarkerSingle {
		out := make([]byte, len(rawPacket)-1)
		copy(out, rawPacket[1:])
		return out, nil
	}
	if rawPacket[0] != ChunkMarkerMulti || len(rawPacket) < ChunkHeaderBytes {
		return nil, errors.New("redrelay: invalid WebRTC chunk header")
	}
	msgID := binary.BigEndian.Uint32(rawPacket[1:5])
	chunkIdx := int(binary.BigEndian.Uint16(rawPacket[5:7]))
	totalChunks := int(binary.BigEndian.Uint16(rawPacket[7:9]))
	if totalChunks < 2 || chunkIdx >= totalChunks {
		return nil, fmt.Errorf("redrelay: malformed WebRTC chunk indices (%d/%d)", chunkIdx, totalChunks)
	}
	payload := make([]byte, len(rawPacket)-ChunkHeaderBytes)
	copy(payload, rawPacket[ChunkHeaderBytes:])

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pending == nil {
		r.pending = make(map[uint32]*chunkAssembly)
	}
	ent, ok := r.pending[msgID]
	if !ok {
		r.pruneLocked(now)
		ent = &chunkAssembly{
			total:     totalChunks,
			parts:     make([][]byte, totalChunks),
			createdAt: now,
		}
		r.pending[msgID] = ent
		r.order = append(r.order, msgID)
	} else if ent.total != totalChunks {
		delete(r.pending, msgID)
		return nil, errors.New("redrelay: inconsistent WebRTC totalChunks")
	}

	if ent.parts[chunkIdx] == nil {
		ent.totalSize += len(payload)
		if ent.totalSize > MaxWebRTCReassembledBytes {
			delete(r.pending, msgID)
			return nil, errors.New("redrelay: reassembled WebRTC frame exceeds max size")
		}
		ent.parts[chunkIdx] = payload
		ent.received++
	}
	if ent.received < ent.total {
		return nil, nil
	}
	delete(r.pending, msgID)
	out := make([]byte, ent.totalSize)
	off := 0
	for _, p := range ent.parts {
		copy(out[off:], p)
		off += len(p)
	}
	return out, nil
}

// Clear drops all incomplete pending assemblies.
func (r *ChunkReassembler) Clear() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pending = nil
	r.order = nil
}

func (r *ChunkReassembler) pruneLocked(now time.Time) {
	kept := r.order[:0]
	for _, id := range r.order {
		ent, exists := r.pending[id]
		if !exists {
			continue
		}
		if now.Sub(ent.createdAt) > WebRTCAssemblyTTL {
			delete(r.pending, id)
			continue
		}
		kept = append(kept, id)
	}
	r.order = kept
	for len(r.pending) >= MaxPendingWebRTCAssemblies && len(r.order) > 0 {
		oldest := r.order[0]
		r.order = r.order[1:]
		delete(r.pending, oldest)
	}
}
