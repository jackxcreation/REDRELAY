package redrelay

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	Tier1LANTimeout        = 250 * time.Millisecond
	Tier2WebRTCTimeout     = 1500 * time.Millisecond
	Tier3RTTRaceTimeout    = 300 * time.Millisecond
	HappyEyeballsStagger   = 150 * time.Millisecond
	MaxMeshPipelineCmds    = 500
	wsMagicGUID            = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

// RTTProbe reports measured round-trip latency to a candidate relay.
type RTTProbe struct {
	RelayID string  `json:"relayId"`
	RTTMs   float64 `json:"rttMs"`
}

// MeshConfig configures a 4-tier Zero-Trust RRM1 MeshClient.
type MeshConfig struct {
	BaseURL          string
	BootstrapHubURLs []string
	Token            string
	NodeID           string
	DB               int
	RelayPolicy      string
	Region           string
	Country          string
	State            string
	Continent        string
	Silent           bool
	HTTPClient       *http.Client
	TLSConfig        *tls.Config
	ProbeRelayFn     func(ctx context.Context, candidate map[string]any, timeout time.Duration) (time.Duration, error)
	WebRTCFactory    WebRTCFactory
}

// MeshClient implements 4-tier RRM1 transport (LAN -> WebRTC/IPv6 -> Regional Relay RTT Race -> Hub WSS).
type MeshClient struct {
	mu                  sync.Mutex
	bootstrapHubURLs    []string
	hubIndex            int
	baseURL             string
	token               string
	nodeID              string
	db                  int
	relayPolicy         string
	region              string
	country             string
	state               string
	continent           string
	silent              bool
	httpClient          *http.Client
	tlsConfig           *tls.Config
	probeRelayFn        func(ctx context.Context, candidate map[string]any, timeout time.Duration) (time.Duration, error)
	webrtcFactory       WebRTCFactory
	keyPair             *X25519KeyPair

	ws                  *rawWSConn
	webrtc              WebRTCPeer
	session             *MeshSession
	hubPublicKey        string
	sessionID           string
	routeID             string
	epoch               uint32
	targetNodePubKey    string
	activeTier          int
	activeMode          string
	activeTransportTier string
	activeRelayID       string
	migrating           bool
	closed              bool

	pendingMu           sync.Mutex
	pending             map[string]pendingMeshReq
	nextReqSeq          uint64
}

type pendingMeshReq struct {
	wireObj map[string]any
	ch      chan meshResp
}

type meshResp struct {
	data map[string]any
	err  error
}

// NewMeshClient creates a MeshClient with a fresh ephemeral X25519 key pair.
func NewMeshClient(cfg MeshConfig) (*MeshClient, error) {
	kp, err := GenerateX25519KeyPair()
	if err != nil {
		return nil, err
	}
	base := strings.TrimRight(cfg.BaseURL, "/")
	if base == "" {
		base = DefaultHub
	}
	urls := make([]string, 0, 1+len(cfg.BootstrapHubURLs))
	seen := map[string]bool{}
	addURL := func(u string) {
		c := strings.TrimRight(strings.TrimSpace(u), "/")
		if c != "" && !seen[c] {
			seen[c] = true
			urls = append(urls, c)
		}
	}
	addURL(base)
	for _, u := range cfg.BootstrapHubURLs {
		addURL(u)
	}
	policy := cfg.RelayPolicy
	if policy != "official_only" && policy != "strict_two_hop" {
		policy = "auto"
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Second}
	}
	return &MeshClient{
		bootstrapHubURLs:    urls,
		baseURL:             base,
		token:               cfg.Token,
		nodeID:              cfg.NodeID,
		db:                  cfg.DB,
		relayPolicy:         policy,
		region:              cfg.Region,
		country:             cfg.Country,
		state:               cfg.State,
		continent:           cfg.Continent,
		silent:              cfg.Silent,
		httpClient:          hc,
		tlsConfig:           cfg.TLSConfig,
		probeRelayFn:        cfg.ProbeRelayFn,
		webrtcFactory:       cfg.WebRTCFactory,
		keyPair:             kp,
		epoch:               1,
		activeTier:          4,
		activeMode:          "hub_fallback",
		activeTransportTier: "TIER4_HUB_WSS",
		activeRelayID:       "hub",
		pending:             make(map[string]pendingMeshReq),
	}, nil
}

// ActiveTransportTier returns TIER1_LAN, TIER2_WEBRTC_P2P, TIER3_REGIONAL_RELAY, or TIER4_HUB_WSS.
func (m *MeshClient) ActiveTransportTier() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.activeTransportTier
}

// PublicKeyHex returns the client's 32-byte X25519 ephemeral public key in hex.
func (m *MeshClient) PublicKeyHex() string {
	return m.keyPair.PublicKeyHex
}

// HappyEyeballsRace runs IPv6 first and starts IPv4 after stagger (RFC 8305 style, 150ms default).
func HappyEyeballsRace[T any](
	ctx context.Context,
	ipv6Fn func(context.Context) (T, error),
	ipv4Fn func(context.Context) (T, error),
	stagger time.Duration,
	timeout time.Duration,
) (T, error) {
	var zero T
	if ipv6Fn == nil && ipv4Fn == nil {
		return zero, errors.New("redrelay: happy eyeballs requires at least one attempt")
	}
	if timeout <= 0 {
		timeout = 1500 * time.Millisecond
	}
	if stagger <= 0 {
		stagger = HappyEyeballsStagger
	}
	raceCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	type resT struct {
		val T
		err error
	}
	outCh := make(chan resT, 2)
	var remaining int32
	if ipv6Fn != nil {
		remaining++
	}
	if ipv4Fn != nil {
		remaining++
	}
	v4Started := int32(0)
	startV4 := func() {
		if ipv4Fn == nil || !atomic.CompareAndSwapInt32(&v4Started, 0, 1) {
			return
		}
		go func() {
			v, err := ipv4Fn(raceCtx)
			outCh <- resT{val: v, err: err}
		}()
	}

	if ipv6Fn != nil {
		go func() {
			v, err := ipv6Fn(raceCtx)
			if err != nil {
				startV4()
			}
			outCh <- resT{val: v, err: err}
		}()
		if ipv4Fn != nil {
			go func() {
				timer := time.NewTimer(stagger)
				defer timer.Stop()
				select {
				case <-timer.C:
					startV4()
				case <-raceCtx.Done():
				}
			}()
		}
	} else {
		startV4()
	}

	var lastErr error
	for int(atomic.LoadInt32(&remaining)) > 0 {
		select {
		case r := <-outCh:
			if r.err == nil {
				cancel()
				return r.val, nil
			}
			lastErr = r.err
			atomic.AddInt32(&remaining, -1)
		case <-raceCtx.Done():
			return zero, raceCtx.Err()
		}
	}
	if lastErr == nil {
		lastErr = errors.New("redrelay: happy eyeballs failed")
	}
	return zero, lastErr
}

// RequestRoutePlan requests a signed 4-tier route plan from /api/mesh/route, rotating bootstrapHubUrls.
func (m *MeshClient) RequestRoutePlan(ctx context.Context, rttProbes []RTTProbe) (map[string]any, error) {
	if rttProbes == nil {
		rttProbes = []RTTProbe{}
	}
	bodyMap := map[string]any{
		"db":                    m.db,
		"clientEphemeralPubKey": m.keyPair.PublicKeyHex,
		"clientRegion":          m.region,
		"clientCountry":         m.country,
		"clientState":           m.state,
		"rttProbes":             rttProbes,
		"relayPolicy":           m.relayPolicy,
	}
	if m.nodeID != "" {
		bodyMap["nodeId"] = m.nodeID
	}
	if m.continent != "" {
		bodyMap["clientContinent"] = m.continent
	}
	rawBody, err := json.Marshal(bodyMap)
	if err != nil {
		return nil, err
	}

	var lastErr error
	m.mu.Lock()
	startIdx := m.hubIndex
	urls := append([]string(nil), m.bootstrapHubURLs...)
	m.mu.Unlock()

	for i := 0; i < len(urls); i++ {
		idx := (startIdx + i) % len(urls)
		target := urls[idx]
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, target+"/api/mesh/route", bytes.NewReader(rawBody))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+m.token)
		req.Header.Set("User-Agent", UserAgent)

		resp, err := m.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		_ = resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		var parsed map[string]any
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&parsed); err != nil {
			lastErr = err
			continue
		}
		okVal, _ := parsed["ok"].(bool)
		if resp.StatusCode >= 200 && resp.StatusCode < 300 && okVal {
			m.mu.Lock()
			m.hubIndex = idx
			m.baseURL = target
			m.mu.Unlock()
			return parsed, nil
		}
		hubErr := &Error{
			StatusCode: resp.StatusCode,
			Code:       stringField(parsed, "code"),
			Message:    stringField(parsed, "error"),
		}
		if resp.StatusCode >= 400 && resp.StatusCode < 500 {
			return nil, hubErr
		}
		lastErr = hubErr
	}
	if lastErr == nil {
		lastErr = errors.New("redrelay: all bootstrapHubUrls failed")
	}
	return nil, lastErr
}

// RaceCandidateRelays probes up to Top-3 ACTIVE relays in parallel within timeout (default 300ms).
func (m *MeshClient) RaceCandidateRelays(ctx context.Context, candidates []map[string]any, timeout time.Duration) []map[string]any {
	if timeout <= 0 {
		timeout = Tier3RTTRaceTimeout
	}
	pool := make([]map[string]any, 0, 3)
	for _, c := range candidates {
		eps, _ := c["endpoints"].(map[string]any)
		if eps != nil && stringField(eps, "wss") != "" {
			pool = append(pool, c)
			if len(pool) == 3 {
				break
			}
		}
	}
	if len(pool) <= 1 {
		return pool
	}

	type probed struct {
		cand map[string]any
		rtt  time.Duration
		ok   bool
	}
	results := make([]probed, len(pool))
	var wg sync.WaitGroup
	for i, c := range pool {
		wg.Add(1)
		go func(idx int, cand map[string]any) {
			defer wg.Done()
			pCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			if m.probeRelayFn != nil {
				rtt, err := m.probeRelayFn(pCtx, cand, timeout)
				results[idx] = probed{cand: cand, rtt: rtt, ok: err == nil}
				return
			}
			eps, _ := cand["endpoints"].(map[string]any)
			wss := stringField(eps, "wss")
			sep := "?"
			if strings.Contains(wss, "?") {
				sep = "&"
			}
			t0 := time.Now()
			ws, err := dialRawWS(pCtx, wss+sep+"probe=1", m.tlsConfig)
			if err != nil {
				results[idx] = probed{cand: cand, ok: false}
				return
			}
			_ = ws.Close()
			results[idx] = probed{cand: cand, rtt: time.Since(t0), ok: true}
		}(i, c)
	}
	wg.Wait()

	var reachable []probed
	var unreachable []map[string]any
	for _, r := range results {
		if r.ok {
			reachable = append(reachable, r)
		} else {
			unreachable = append(unreachable, r.cand)
		}
	}
	sort.Slice(reachable, func(i, j int) bool { return reachable[i].rtt < reachable[j].rtt })
	ordered := make([]map[string]any, 0, len(pool))
	for _, r := range reachable {
		ordered = append(ordered, r.cand)
	}
	ordered = append(ordered, unreachable...)
	return ordered
}

// ConnectWithPlan verifies the Hub Ed25519 grant and walks the 4-tier waterfall.
func (m *MeshClient) ConnectWithPlan(ctx context.Context, plan map[string]any) (map[string]any, error) {
	t0 := time.Now()
	pub := stringField(plan, "hubPublicKeyPem")
	if pub == "" {
		pub = stringField(plan, "hubPublicKeyHex")
	}
	if pub == "" {
		pub = m.hubPublicKey
	}
	nodePub := stringField(plan, "targetNodePubKey")
	grant, _ := plan["grant"].(map[string]any)
	sig := stringField(plan, "signature")
	routeID := stringField(plan, "routeId")

	check := VerifyRelaySessionGrant(grant, sig, pub, routeID, m.keyPair.PublicKeyHex, nodePub, nil)
	if !check.OK {
		return nil, &MeshCryptoError{Code: check.Code, Message: check.Error}
	}

	epVal := uint32(1)
	if epNum, ok := toUnixInt64(plan["epoch"]); ok && epNum > 0 {
		epVal = uint32(epNum)
	}
	m.mu.Lock()
	m.hubPublicKey = pub
	m.sessionID = stringField(plan, "sessionId")
	m.routeID = routeID
	m.epoch = epVal
	m.targetNodePubKey = nodePub
	m.mu.Unlock()

	tiers, _ := plan["tiers"].([]any)
	for _, rawT := range tiers {
		t, ok := rawT.(map[string]any)
		if !ok {
			continue
		}
		mode := stringField(t, "mode")
		switch mode {
		case "lan_direct":
			lanEps, _ := t["lanEndpoints"].([]any)
			if len(lanEps) > 0 && m.tryRaceLANEndpoints(ctx, lanEps, routeID, epVal, grant, sig) == nil {
				m.setTier("TIER1_LAN", 1, "lan_direct", "lan_direct", time.Since(t0))
				return map[string]any{"mode": "lan_direct", "tier": 1, "activeTransportTier": "TIER1_LAN"}, nil
			}
		case "p2p_ipv6":
			if ep := stringField(t, "endpoint"); ep != "" {
				if err := m.openEncryptedSocket(ctx, ep, routeID, "p2p_ipv6", epVal, grant, sig, Tier2WebRTCTimeout); err == nil {
					m.setTier("TIER2_WEBRTC_P2P", 2, "p2p_ipv6", "p2p_ipv6", time.Since(t0))
					return map[string]any{"mode": "p2p_ipv6", "tier": 2, "activeTransportTier": "TIER2_WEBRTC_P2P"}, nil
				}
			}
		case "p2p_webrtc", "webrtc_p2p":
			if m.webrtcFactory != nil {
				if err := m.openWebRTCDataChannel(ctx, t, routeID, epVal, grant, sig); err == nil {
					m.setTier("TIER2_WEBRTC_P2P", 2, "p2p_webrtc", "p2p_webrtc", time.Since(t0))
					return map[string]any{"mode": "p2p_webrtc", "tier": 2, "activeTransportTier": "TIER2_WEBRTC_P2P"}, nil
				}
			}
		case "regional_relay":
			var pool []map[string]any
			if cands, ok := t["candidates"].([]any); ok {
				for _, item := range cands {
					if mp, ok := item.(map[string]any); ok {
						pool = append(pool, mp)
					}
				}
			}
			if len(pool) == 0 {
				if rel, ok := t["relay"].(map[string]any); ok {
					pool = append(pool, rel)
				}
			}
			for _, cand := range m.RaceCandidateRelays(ctx, pool, Tier3RTTRaceTimeout) {
				eps, _ := cand["endpoints"].(map[string]any)
				wss := stringField(eps, "wss")
				if wss == "" {
					continue
				}
				rid := stringField(cand, "relayId")
				if err := m.openEncryptedSocket(ctx, wss, routeID, rid, epVal, grant, sig, 2500*time.Millisecond); err == nil {
					m.setTier("TIER3_REGIONAL_RELAY", 3, "regional_relay", rid, time.Since(t0))
					return map[string]any{"mode": "regional_relay", "tier": 3, "relayId": rid, "activeTransportTier": "TIER3_REGIONAL_RELAY"}, nil
				}
			}
		case "strict_two_hop":
			if entry, ok := t["entryRelay"].(map[string]any); ok {
				eps, _ := entry["endpoints"].(map[string]any)
				wss := stringField(eps, "wss")
				entryRoute := stringField(t, "entryRouteId")
				rid := stringField(entry, "relayId")
				if wss != "" && entryRoute != "" {
					if err := m.openEncryptedSocket(ctx, wss, entryRoute, rid, epVal, grant, sig, 2500*time.Millisecond); err == nil {
						m.setTier("TIER3_REGIONAL_RELAY", 3, "strict_two_hop", rid, time.Since(t0))
						return map[string]any{"mode": "strict_two_hop", "tier": 3, "entryRelayId": rid, "activeTransportTier": "TIER3_REGIONAL_RELAY"}, nil
					}
				}
			}
		}
	}

	m.setTier("TIER4_HUB_WSS", 4, "hub_fallback", "hub", time.Since(t0))
	return map[string]any{"mode": "hub_fallback", "tier": 4, "activeTransportTier": "TIER4_HUB_WSS"}, nil
}

func (m *MeshClient) tryRaceLANEndpoints(ctx context.Context, rawEps []any, routeID string, epoch uint32, grant map[string]any, sig string) error {
	var endpoints []string
	for _, item := range rawEps {
		if epMap, ok := item.(map[string]any); ok {
			if ep := stringField(epMap, "endpoint"); ep != "" {
				endpoints = append(endpoints, ep)
			}
		}
	}
	if len(endpoints) == 0 {
		return errors.New("redrelay: no LAN direct endpoints")
	}
	raceCtx, cancel := context.WithTimeout(ctx, Tier1LANTimeout)
	defer cancel()

	shared, err := ComputeX25519SharedSecret(m.keyPair.PrivateKey, m.targetNodePubKey)
	if err != nil {
		return err
	}
	sid := stringField(grant, "sessionId")
	hsSalt := sha256.Sum256([]byte(routeID + ":handshake"))
	hsKey := HKDFSHA256(shared, hsSalt[:], []byte("redrelay-mesh-v1:handshake"), 32)
	hsPlain, err := json.Marshal(map[string]any{"type": "mesh_handshake", "grant": grant, "signature": sig})
	if err != nil {
		return err
	}
	hsFrame, err := EncryptFrame(hsKey, routeID, RRM1DirC2N, epoch, 1, hsPlain, RRM1FlagHandshake, m.keyPair.PublicKey, false)
	if err != nil {
		return err
	}

	type attemptRes struct {
		ws   *rawWSConn
		sess *MeshSession
		err  error
	}
	ch := make(chan attemptRes, len(endpoints))
	for _, ep := range endpoints {
		go func(endpoint string) {
			nextSess, sErr := NewMeshSession("client", routeID, sid, shared, epoch)
			if sErr != nil {
				ch <- attemptRes{err: sErr}
				return
			}
			sep := "?"
			if strings.Contains(endpoint, "?") {
				sep = "&"
			}
			ws, wErr := dialRawWS(raceCtx, endpoint+sep+"routeId="+routeID+"&side=a", m.tlsConfig)
			if wErr != nil {
				nextSess.Close()
				ch <- attemptRes{err: wErr}
				return
			}
			hsDone := make(chan error, 1)
			go func() {
				for {
					op, payload, rErr := ws.readFrame()
					if rErr != nil {
						_ = ws.Close()
						select {
						case hsDone <- rErr:
						default:
						}
						return
					}
					if op == 0x2 || op == 0x0 {
						m.onInboundFrame(payload, nextSess, routeID, sid, hsDone)
					}
				}
			}()
			nextSess.SendSeqNo = 1
			if sErr := ws.writeBinary(hsFrame); sErr != nil {
				_ = ws.Close()
				nextSess.Close()
				ch <- attemptRes{err: sErr}
				return
			}
			select {
			case hErr := <-hsDone:
				if hErr != nil {
					_ = ws.Close()
					nextSess.Close()
					ch <- attemptRes{err: hErr}
					return
				}
				ch <- attemptRes{ws: ws, sess: nextSess}
			case <-raceCtx.Done():
				_ = ws.Close()
				nextSess.Close()
				ch <- attemptRes{err: raceCtx.Err()}
			}
		}(ep)
	}

	var won bool
	var lastErr error
	for i := 0; i < len(endpoints); i++ {
		res := <-ch
		if res.err == nil && !won {
			won = true
			cancel()
			m.mu.Lock()
			m.ws = res.ws
			m.session = res.sess
			m.routeID = routeID
			m.epoch = epoch
			m.activeRelayID = "lan_direct"
			m.mu.Unlock()
		} else if res.err == nil {
			_ = res.ws.Close()
			res.sess.Close()
		} else {
			lastErr = res.err
		}
	}
	if won {
		return nil
	}
	if lastErr == nil {
		lastErr = errors.New("redrelay: all LAN direct endpoints unreachable")
	}
	return lastErr
}

func (m *MeshClient) openWebRTCDataChannel(ctx context.Context, tier map[string]any, routeID string, epoch uint32, grant map[string]any, sig string) error {
	peer, err := m.webrtcFactory()
	if err != nil {
		return err
	}
	var stunURLs []string
	if rawStun, ok := tier["stunUrls"].([]any); ok {
		for _, s := range rawStun {
			if str, ok := s.(string); ok && str != "" {
				stunURLs = append(stunURLs, str)
			}
		}
	}
	wCtx, cancel := context.WithTimeout(ctx, Tier2WebRTCTimeout)
	defer cancel()
	if _, err := peer.CreateOffer(wCtx, stunURLs, m.sessionID); err != nil {
		_ = peer.Close()
		return err
	}
	if err := peer.WaitForOpen(wCtx, Tier2WebRTCTimeout); err != nil {
		_ = peer.Close()
		return err
	}
	shared, err := ComputeX25519SharedSecret(m.keyPair.PrivateKey, m.targetNodePubKey)
	if err != nil {
		_ = peer.Close()
		return err
	}
	nextSess, err := NewMeshSession("client", routeID, m.sessionID, shared, epoch)
	if err != nil {
		_ = peer.Close()
		return err
	}
	hsDone := make(chan error, 1)
	peer.SetOnFrame(func(frame []byte) {
		m.onInboundFrame(frame, nextSess, routeID, m.sessionID, hsDone)
	})
	hsSalt := sha256.Sum256([]byte(routeID + ":handshake"))
	hsKey := HKDFSHA256(shared, hsSalt[:], []byte("redrelay-mesh-v1:handshake"), 32)
	hsPlain, err := json.Marshal(map[string]any{"type": "mesh_handshake", "grant": grant, "signature": sig})
	if err != nil {
		_ = peer.Close()
		return err
	}
	hsFrame, err := EncryptFrame(hsKey, routeID, RRM1DirC2N, epoch, 1, hsPlain, RRM1FlagHandshake, m.keyPair.PublicKey, false)
	if err != nil {
		_ = peer.Close()
		return err
	}
	nextSess.SendSeqNo = 1
	if err := peer.SendFrame(hsFrame); err != nil {
		_ = peer.Close()
		return err
	}
	select {
	case err := <-hsDone:
		if err != nil {
			_ = peer.Close()
			return err
		}
	case <-wCtx.Done():
		_ = peer.Close()
		return wCtx.Err()
	}
	m.mu.Lock()
	m.webrtc = peer
	m.session = nextSess
	m.mu.Unlock()
	return nil
}

func (m *MeshClient) openEncryptedSocket(
	ctx context.Context,
	endpoint string,
	routeID string,
	relayID string,
	epoch uint32,
	grant map[string]any,
	sig string,
	timeout time.Duration,
) error {
	shared, err := ComputeX25519SharedSecret(m.keyPair.PrivateKey, m.targetNodePubKey)
	if err != nil {
		return err
	}
	sid := stringField(grant, "sessionId")
	nextSess, err := NewMeshSession("client", routeID, sid, shared, epoch)
	if err != nil {
		return err
	}
	sep := "?"
	if strings.Contains(endpoint, "?") {
		sep = "&"
	}
	dCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ws, err := dialRawWS(dCtx, endpoint+sep+"routeId="+routeID+"&side=a", m.tlsConfig)
	if err != nil {
		return err
	}

	hsDone := make(chan error, 1)
	go func() {
		for {
			op, payload, rErr := ws.readFrame()
			if rErr != nil {
				_ = ws.Close()
				select {
				case hsDone <- rErr:
				default:
				}
				return
			}
			if op == 0x2 || op == 0x0 {
				m.onInboundFrame(payload, nextSess, routeID, sid, hsDone)
			}
		}
	}()

	hsSalt := sha256.Sum256([]byte(routeID + ":handshake"))
	hsKey := HKDFSHA256(shared, hsSalt[:], []byte("redrelay-mesh-v1:handshake"), 32)
	hsPlain, err := json.Marshal(map[string]any{"type": "mesh_handshake", "grant": grant, "signature": sig})
	if err != nil {
		_ = ws.Close()
		return err
	}
	hsFrame, err := EncryptFrame(hsKey, routeID, RRM1DirC2N, epoch, 1, hsPlain, RRM1FlagHandshake, m.keyPair.PublicKey, false)
	if err != nil {
		_ = ws.Close()
		return err
	}
	nextSess.SendSeqNo = 1
	if err := ws.writeBinary(hsFrame); err != nil {
		_ = ws.Close()
		return err
	}

	select {
	case hErr := <-hsDone:
		if hErr != nil {
			_ = ws.Close()
			return hErr
		}
	case <-dCtx.Done():
		_ = ws.Close()
		return dCtx.Err()
	}

	m.mu.Lock()
	m.ws = ws
	m.session = nextSess
	m.routeID = routeID
	m.epoch = epoch
	m.activeRelayID = relayID
	m.mu.Unlock()
	return nil
}

func (m *MeshClient) onInboundFrame(frame []byte, sess *MeshSession, rID, sid string, hsDone chan error) {
	hdr, pt, err := sess.Decrypt(frame)
	if err != nil {
		select {
		case hsDone <- err:
		default:
		}
		return
	}
	var payload map[string]any
	dec := json.NewDecoder(bytes.NewReader(pt))
	dec.UseNumber()
	if err := dec.Decode(&payload); err != nil {
		return
	}
	if hdr.Flags == RRM1FlagKeyConfirm && stringField(payload, "type") == "mesh_handshake_ack" {
		ok := VerifyHandshakeConfirmTag(stringField(payload, "confirmTag"), sess.ConfirmKey, rID, sid, m.keyPair.PublicKeyHex, m.targetNodePubKey, "node")
		if ok {
			select {
			case hsDone <- nil:
			default:
			}
		} else {
			select {
			case hsDone <- &MeshCryptoError{Code: "MITM_CONFIRM_TAG", Message: "Handshake confirmTag mismatch"}:
			default:
			}
		}
		return
	}
	if stringField(payload, "type") == "migrate_relay" {
		go func() {
			_, _ = m.MigrateTo(context.Background(), payload)
		}()
		return
	}
	id := stringField(payload, "id")
	if id == "" {
		return
	}
	m.pendingMu.Lock()
	req, exists := m.pending[id]
	if exists {
		delete(m.pending, id)
	}
	m.pendingMu.Unlock()
	if !exists {
		return
	}
	if okVal, _ := payload["ok"].(bool); okVal {
		req.ch <- meshResp{data: payload}
	} else {
		req.ch <- meshResp{err: &Error{StatusCode: 500, Code: stringField(payload, "code"), Message: stringField(payload, "error")}}
	}
}

func (m *MeshClient) setTier(label string, tier int, mode, relayID string, elapsed time.Duration) {
	m.mu.Lock()
	m.activeTransportTier = label
	m.activeTier = tier
	m.activeMode = mode
	m.activeRelayID = relayID
	silent := m.silent
	m.mu.Unlock()
	if !silent {
		fmt.Printf("[RedRelay] Transport: %s (%dms)\n", label, elapsed.Milliseconds())
	}
}

// IsActive reports whether an encrypted DataChannel or WebSocket mesh tunnel is active.
func (m *MeshClient) IsActive() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	rtcOK := m.webrtc != nil && m.webrtc.IsOpen()
	wsOK := m.ws != nil && !m.ws.isClosed()
	return (rtcOK || wsOK) && m.session != nil && !m.session.Closed
}

// SendCommand executes a single Redis command over the active RRM1 encrypted tunnel.
func (m *MeshClient) SendCommand(ctx context.Context, cmd []any) (map[string]any, error) {
	return m.sendPayload(ctx, map[string]any{"cmd": cmd, "db": m.db})
}

// SendPipeline sends up to 500 commands in a single encrypted RRM1 frame.
func (m *MeshClient) SendPipeline(ctx context.Context, commands [][]any, atomic bool) (map[string]any, error) {
	if len(commands) > MaxMeshPipelineCmds {
		return nil, fmt.Errorf("redrelay: mesh pipeline exceeds max %d commands", MaxMeshPipelineCmds)
	}
	return m.sendPayload(ctx, map[string]any{"pipeline": commands, "atomic": atomic, "db": m.db})
}

func (m *MeshClient) sendPayload(ctx context.Context, body map[string]any) (map[string]any, error) {
	seq := atomic.AddUint64(&m.nextReqSeq, 1)
	id := fmt.Sprintf("go-%d-%d", time.Now().UnixNano(), seq)
	wire := make(map[string]any, len(body)+2)
	for k, v := range body {
		wire[k] = v
	}
	wire["id"] = id
	wire["correlationId"] = "cid_" + id

	ch := make(chan meshResp, 1)
	m.pendingMu.Lock()
	m.pending[id] = pendingMeshReq{wireObj: wire, ch: ch}
	m.pendingMu.Unlock()

	m.mu.Lock()
	canSend := !m.migrating && m.session != nil && !m.session.Closed && ((m.webrtc != nil && m.webrtc.IsOpen()) || (m.ws != nil && !m.ws.isClosed()))
	sess := m.session
	rtc := m.webrtc
	ws := m.ws
	m.mu.Unlock()

	if canSend {
		frame, err := sess.EncryptJSON(wire, RRM1FlagData, nil)
		if err != nil {
			m.pendingMu.Lock()
			delete(m.pending, id)
			m.pendingMu.Unlock()
			return nil, err
		}
		if err := sendOnTransport(rtc, ws, frame); err != nil {
			return nil, err
		}
	}

	select {
	case resp := <-ch:
		return resp.data, resp.err
	case <-ctx.Done():
		m.pendingMu.Lock()
		delete(m.pending, id)
		m.pendingMu.Unlock()
		return nil, ctx.Err()
	}
}

func sendOnTransport(rtc WebRTCPeer, ws *rawWSConn, frame []byte) error {
	if rtc != nil && rtc.IsOpen() {
		return rtc.SendFrame(frame)
	}
	if ws != nil && !ws.isClosed() {
		return ws.writeBinary(frame)
	}
	return errors.New("redrelay: no active mesh transport")
}

// MigrateTo performs a sub-500ms tunnel swap and replays in-flight pending commands with zero loss.
func (m *MeshClient) MigrateTo(ctx context.Context, migrateFrame map[string]any) (map[string]any, error) {
	t0 := time.Now()
	m.mu.Lock()
	m.migrating = true
	oldWS := m.ws
	oldRTC := m.webrtc
	oldSess := m.session
	oldEpoch := m.epoch
	hubPub := m.hubPublicKey
	nodePub := m.targetNodePubKey
	m.mu.Unlock()

	tierNum, _ := toUnixInt64(migrateFrame["tier"])
	newEndpoint := stringField(migrateFrame, "relayEndpoint")
	if tierNum == 4 || newEndpoint == "" {
		m.mu.Lock()
		m.ws = nil
		m.webrtc = nil
		m.session = nil
		m.migrating = false
		m.mu.Unlock()
		m.setTier("TIER4_HUB_WSS", 4, "hub_fallback", "hub", time.Since(t0))
		if oldSess != nil {
			oldSess.Close()
		}
		if oldRTC != nil {
			_ = oldRTC.Close()
		}
		if oldWS != nil {
			_ = oldWS.Close()
		}
		return map[string]any{"tier": 4, "mode": "hub_fallback", "elapsedMs": time.Since(t0).Milliseconds()}, nil
	}

	newRouteID := stringField(migrateFrame, "newRouteId")
	if newRouteID == "" {
		newRouteID = stringField(migrateFrame, "routeId")
	}
	newRelayID := stringField(migrateFrame, "relayId")
	newEpoch := oldEpoch + 1
	if ep, ok := toUnixInt64(migrateFrame["epoch"]); ok && ep > 0 {
		newEpoch = uint32(ep)
	}
	grant, _ := migrateFrame["grant"].(map[string]any)
	sig := stringField(migrateFrame, "signature")
	check := VerifyRelaySessionGrant(grant, sig, hubPub, newRouteID, m.keyPair.PublicKeyHex, nodePub, nil)
	if !check.OK {
		m.mu.Lock()
		m.migrating = false
		m.mu.Unlock()
		return nil, &MeshCryptoError{Code: check.Code, Message: check.Error}
	}

	deadline := 450 * time.Millisecond
	if dMs, ok := toUnixInt64(migrateFrame["deadlineMs"]); ok && dMs > 0 && dMs < 450 {
		deadline = time.Duration(dMs) * time.Millisecond
	}
	if err := m.openEncryptedSocket(ctx, newEndpoint, newRouteID, newRelayID, newEpoch, grant, sig, deadline); err != nil {
		m.mu.Lock()
		m.migrating = false
		m.mu.Unlock()
		return nil, err
	}

	m.mu.Lock()
	m.webrtc = nil
	m.migrating = false
	sess := m.session
	ws := m.ws
	m.mu.Unlock()
	m.setTier("TIER3_REGIONAL_RELAY", 3, "regional_relay", newRelayID, time.Since(t0))

	replayed := 0
	m.pendingMu.Lock()
	snapshot := make([]pendingMeshReq, 0, len(m.pending))
	for _, r := range m.pending {
		snapshot = append(snapshot, r)
	}
	m.pendingMu.Unlock()

	for _, r := range snapshot {
		if sess != nil && ws != nil && !ws.isClosed() {
			if frame, err := sess.EncryptJSON(r.wireObj, RRM1FlagData, nil); err == nil {
				if ws.writeBinary(frame) == nil {
					replayed++
				}
			}
		}
	}
	if oldSess != nil {
		oldSess.Close()
	}
	if oldRTC != nil {
		_ = oldRTC.Close()
	}
	if oldWS != nil && oldWS != ws {
		_ = oldWS.Close()
	}
	return map[string]any{"tier": 3, "relayId": newRelayID, "elapsedMs": time.Since(t0).Milliseconds(), "replayed": replayed}, nil
}

// Close closes active mesh connections and clears pending requests.
func (m *MeshClient) Close() error {
	m.mu.Lock()
	m.closed = true
	ws := m.ws
	rtc := m.webrtc
	sess := m.session
	m.ws = nil
	m.webrtc = nil
	m.session = nil
	m.mu.Unlock()

	m.pendingMu.Lock()
	for id, r := range m.pending {
		delete(m.pending, id)
		select {
		case r.ch <- meshResp{err: errors.New("redrelay: mesh client closed")}:
		default:
		}
	}
	m.pendingMu.Unlock()

	if sess != nil {
		sess.Close()
	}
	if rtc != nil {
		_ = rtc.Close()
	}
	if ws != nil {
		_ = ws.Close()
	}
	return nil
}

// --- Pure Go RFC 6455 binary WebSocket client (TCP_NODELAY, no permessage-deflate) ---

type rawWSConn struct {
	netConn net.Conn
	br      *bufio.Reader
	wmu     sync.Mutex
	closed  int32
}

func dialRawWS(ctx context.Context, rawURL string, tlsCfg *tls.Config) (*rawWSConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	host := u.Host
	hostname := u.Hostname()
	if u.Port() == "" {
		if u.Scheme == "wss" || u.Scheme == "https" {
			host = net.JoinHostPort(hostname, "443")
		} else {
			host = net.JoinHostPort(hostname, "80")
		}
	}
	// Go's net.Dialer implements RFC 8305 Happy Eyeballs natively (FallbackDelay=150ms)
	dialer := &net.Dialer{Timeout: 5 * time.Second, FallbackDelay: HappyEyeballsStagger}
	tcpRaw, err := dialer.DialContext(ctx, "tcp", host)
	if err != nil {
		return nil, err
	}
	if tc, ok := tcpRaw.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
	var conn net.Conn = tcpRaw
	if u.Scheme == "wss" || u.Scheme == "https" {
		cfg := &tls.Config{ServerName: hostname}
		if tlsCfg != nil {
			cfg = tlsCfg.Clone()
			if cfg.ServerName == "" {
				cfg.ServerName = hostname
			}
		}
		tc := tls.Client(tcpRaw, cfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			_ = tcpRaw.Close()
			return nil, err
		}
		conn = tc
	}

	nonceBytes := make([]byte, 16)
	_, _ = rand.Read(nonceBytes)
	wsKey := base64.StdEncoding.EncodeToString(nonceBytes)
	reqURI := u.RequestURI()
	if reqURI == "" {
		reqURI = "/"
	}
	handshake := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		reqURI, u.Host, wsKey,
	)
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	if _, err := conn.Write([]byte(handshake)); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReaderSize(conn, 8192)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		_ = conn.Close()
		if err == nil {
			err = fmt.Errorf("redrelay: websocket upgrade failed: %s", strings.TrimSpace(statusLine))
		}
		return nil, err
	}
	var acceptHdr string
	for {
		line, hErr := br.ReadString('\n')
		if hErr != nil {
			_ = conn.Close()
			return nil, hErr
		}
		trim := strings.TrimSpace(line)
		if trim == "" {
			break
		}
		if k, v, ok := strings.Cut(trim, ":"); ok && strings.EqualFold(strings.TrimSpace(k), "Sec-WebSocket-Accept") {
			acceptHdr = strings.TrimSpace(v)
		}
	}
	h := sha1.Sum([]byte(wsKey + wsMagicGUID))
	expectedAccept := base64.StdEncoding.EncodeToString(h[:])
	if acceptHdr != expectedAccept {
		_ = conn.Close()
		return nil, errors.New("redrelay: invalid Sec-WebSocket-Accept header")
	}
	_ = conn.SetDeadline(time.Time{})
	return &rawWSConn{netConn: conn, br: br}, nil
}

func (w *rawWSConn) isClosed() bool {
	return atomic.LoadInt32(&w.closed) != 0
}

func (w *rawWSConn) writeBinary(payload []byte) error {
	return w.writeFrame(0x2, payload)
}

func (w *rawWSConn) writeFrame(opcode byte, payload []byte) error {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	if w.isClosed() {
		return net.ErrClosed
	}
	n := len(payload)
	var hdr [14]byte
	hdr[0] = 0x80 | (opcode & 0x0F)
	hdrLen := 2
	switch {
	case n < 126:
		hdr[1] = 0x80 | byte(n)
	case n <= 65535:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hdrLen = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hdrLen = 10
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	copy(hdr[hdrLen:hdrLen+4], mask[:])
	hdrLen += 4

	buf := make([]byte, hdrLen+n)
	copy(buf[:hdrLen], hdr[:hdrLen])
	for i := 0; i < n; i++ {
		buf[hdrLen+i] = payload[i] ^ mask[i&3]
	}
	_, err := w.netConn.Write(buf)
	return err
}

func (w *rawWSConn) readFrame() (byte, []byte, error) {
	var msgBuf []byte
	var msgOpcode byte
	for {
		var h2 [2]byte
		if _, err := io.ReadFull(w.br, h2[:]); err != nil {
			return 0, nil, err
		}
		fin := (h2[0] & 0x80) != 0
		op := h2[0] & 0x0F
		masked := (h2[1] & 0x80) != 0
		length := uint64(h2[1] & 0x7F)
		if length == 126 {
			var ext [2]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		} else if length == 127 {
			var ext [8]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > uint64(RRM1MaxWireFrameBytes) {
			return 0, nil, errors.New("redrelay: websocket frame too large")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(w.br, mask[:]); err != nil {
				return 0, nil, err
			}
		}
		payload := make([]byte, int(length))
		if length > 0 {
			if _, err := io.ReadFull(w.br, payload); err != nil {
				return 0, nil, err
			}
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i&3]
			}
		}
		switch op {
		case 0x8:
			_ = w.Close()
			return 0x8, nil, io.EOF
		case 0x9:
			_ = w.writeFrame(0xA, payload)
			continue
		case 0xA:
			continue
		}
		if op != 0x0 {
			msgOpcode = op
		}
		msgBuf = append(msgBuf, payload...)
		if fin {
			return msgOpcode, msgBuf, nil
		}
	}
}

func (w *rawWSConn) Close() error {
	if atomic.CompareAndSwapInt32(&w.closed, 0, 1) {
		return w.netConn.Close()
	}
	return nil
}
