//go:build webrtc

package redrelay

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// NewPionWebRTCPeer creates a pure-Go pion/webrtc/v4 Tier-2 peer adapter (opt-in via `-tags webrtc`).
func NewPionWebRTCPeer() (WebRTCPeer, error) {
	return &pionPeer{
		reassembler: &ChunkReassembler{},
		openCh:      make(chan struct{}),
	}, nil
}

type pionPeer struct {
	mu          sync.Mutex
	pc          *webrtc.PeerConnection
	dc          *webrtc.DataChannel
	reassembler *ChunkReassembler
	onFrame     func([]byte)
	openCh      chan struct{}
	opened      bool
	closed      bool
}

func (p *pionPeer) CreateOffer(ctx context.Context, stunURLs []string, sessionID string) (map[string]any, error) {
	if len(stunURLs) == 0 {
		stunURLs = []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"}
	}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{
		ICEServers: []webrtc.ICEServer{{URLs: stunURLs}},
	})
	if err != nil {
		return nil, err
	}
	ordered := true
	dc, err := pc.CreateDataChannel(WebRTCDataChannelLabel, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		_ = pc.Close()
		return nil, err
	}
	p.mu.Lock()
	p.pc = pc
	p.dc = dc
	p.mu.Unlock()

	dc.OnOpen(func() {
		p.mu.Lock()
		if !p.opened {
			p.opened = true
			close(p.openCh)
		}
		p.mu.Unlock()
	})
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		whole, err := p.reassembler.Push(msg.Data)
		if err != nil || whole == nil {
			return
		}
		p.mu.Lock()
		cb := p.onFrame
		p.mu.Unlock()
		if cb != nil {
			cb(whole)
		}
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		_ = p.Close()
		return nil, err
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		_ = p.Close()
		return nil, err
	}
	gatherComplete := webrtc.GatheringCompletePromise(pc)
	select {
	case <-gatherComplete:
	case <-ctx.Done():
		_ = p.Close()
		return nil, ctx.Err()
	}
	local := pc.LocalDescription()
	return map[string]any{
		"sessionId":       sessionID,
		"sdp":             local.SDP,
		"dtlsFingerprint": ExtractDtlsFingerprintFromSdp(local.SDP),
	}, nil
}

func (p *pionPeer) ApplyAnswer(answer map[string]any, hubPublicKey string, expectedFingerprint string) error {
	sdp := stringField(answer, "sdp")
	if env, ok := answer["envelope"].(map[string]any); ok {
		sig := stringField(answer, "signature")
		res := VerifyWebRTCSignalEnvelope(env, sig, hubPublicKey, "", sdp, expectedFingerprint, nil)
		if !res.OK {
			return &MeshCryptoError{Code: res.Code, Message: res.Error}
		}
	} else if expectedFingerprint != "" {
		sdpFp := ExtractDtlsFingerprintFromSdp(sdp)
		expFp := NormalizeDtlsFingerprint(expectedFingerprint)
		if sdpFp == "" || !strings.EqualFold(strings.ReplaceAll(sdpFp, ":", ""), strings.ReplaceAll(expFp, ":", "")) {
			return &MeshCryptoError{Code: "MITM_DTLS_MISMATCH", Message: "Answer DTLS fingerprint mismatch"}
		}
	}
	p.mu.Lock()
	pc := p.pc
	p.mu.Unlock()
	if pc == nil {
		return errors.New("redrelay: peer connection not initialized")
	}
	return pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp})
}

func (p *pionPeer) AddICECandidate(candidate any) error {
	p.mu.Lock()
	pc := p.pc
	p.mu.Unlock()
	if pc == nil {
		return nil
	}
	b, err := json.Marshal(candidate)
	if err != nil {
		return err
	}
	var init webrtc.ICECandidateInit
	if err := json.Unmarshal(b, &init); err != nil {
		return err
	}
	return pc.AddICECandidate(init)
}

func (p *pionPeer) WaitForOpen(ctx context.Context, timeout time.Duration) error {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-p.openCh:
		return nil
	case <-timer.C:
		_ = p.Close()
		return errors.New("redrelay: WebRTC DataChannel connect timeout")
	case <-ctx.Done():
		_ = p.Close()
		return ctx.Err()
	}
}

func (p *pionPeer) SendFrame(rawFrame []byte) error {
	p.mu.Lock()
	dc := p.dc
	opened := p.opened && !p.closed
	p.mu.Unlock()
	if !opened || dc == nil {
		return errors.New("redrelay: WebRTC DataChannel not open")
	}
	pkts, err := EncodeChunkedFrames(rawFrame, nil)
	if err != nil {
		return err
	}
	for _, pkt := range pkts {
		if err := dc.Send(pkt); err != nil {
			return err
		}
	}
	return nil
}

func (p *pionPeer) SetOnFrame(cb func([]byte)) {
	p.mu.Lock()
	p.onFrame = cb
	p.mu.Unlock()
}

func (p *pionPeer) IsOpen() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.opened && !p.closed
}

func (p *pionPeer) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	pc := p.pc
	p.pc = nil
	p.dc = nil
	p.mu.Unlock()
	p.reassembler.Clear()
	if pc != nil {
		return pc.Close()
	}
	return nil
}
