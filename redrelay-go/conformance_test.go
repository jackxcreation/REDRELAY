package redrelay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func loadConformanceVectors(t *testing.T) map[string]any {
	t.Helper()
	candidates := []string{
		filepath.Join("..", "docs", "conformance", "rrm1-vectors.json"),
		filepath.Join("docs", "conformance", "rrm1-vectors.json"),
	}
	var raw []byte
	var err error
	for _, p := range candidates {
		raw, err = os.ReadFile(p)
		if err == nil {
			break
		}
	}
	if err != nil {
		t.Fatalf("read rrm1-vectors.json: %v", err)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var out map[string]any
	if err := dec.Decode(&out); err != nil {
		t.Fatalf("decode rrm1-vectors.json: %v", err)
	}
	return out
}

func TestConformanceX25519AndHKDF(t *testing.T) {
	vec := loadConformanceVectors(t)
	xk := vec["x25519Hkdf"].(map[string]any)

	cPriv, _ := hex.DecodeString(xk["clientPrivHex"].(string))
	cPub, err := X25519PublicFromPrivate(cPriv)
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(cPub); got != xk["clientPubHex"].(string) {
		t.Fatalf("clientPub = %s, want %s", got, xk["clientPubHex"])
	}

	nPriv, _ := hex.DecodeString(xk["nodePrivHex"].(string))
	nPub, err := X25519PublicFromPrivate(nPriv)
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(nPub); got != xk["nodePubHex"].(string) {
		t.Fatalf("nodePub = %s, want %s", got, xk["nodePubHex"])
	}

	shared, err := ComputeX25519SharedSecret(cPriv, nPub)
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(shared); got != xk["sharedSecretHex"].(string) {
		t.Fatalf("sharedSecret = %s, want %s", got, xk["sharedSecretHex"])
	}

	sk, err := DeriveSessionKeys(shared, xk["routeId"].(string), xk["sessionId"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(sk.C2NKey) != xk["c2nKeyHex"].(string) {
		t.Fatalf("c2nKey mismatch")
	}
	if hex.EncodeToString(sk.N2CKey) != xk["n2cKeyHex"].(string) {
		t.Fatalf("n2cKey mismatch")
	}
	if hex.EncodeToString(sk.ConfirmKey) != xk["confirmKeyHex"].(string) {
		t.Fatalf("confirmKey mismatch")
	}

	cTag, err := ComputeHandshakeConfirmTag(sk.ConfirmKey, xk["routeId"].(string), xk["sessionId"].(string), cPub, nPub, "client")
	if err != nil || cTag != xk["clientConfirmTagHex"].(string) {
		t.Fatalf("client confirm tag mismatch: %s (err=%v)", cTag, err)
	}
	nTag, err := ComputeHandshakeConfirmTag(sk.ConfirmKey, xk["routeId"].(string), xk["sessionId"].(string), cPub, nPub, "node")
	if err != nil || nTag != xk["nodeReadyTagHex"].(string) {
		t.Fatalf("node ready tag mismatch: %s (err=%v)", nTag, err)
	}

	if _, err := ComputeX25519SharedSecret(cPriv, xk["lowOrderZeroPubHex"].(string)); err == nil {
		t.Fatal("expected RFC 7748 all-zero low-order point to be rejected")
	}
}

func TestConformanceEd25519GrantAndWebRTCSignal(t *testing.T) {
	vec := loadConformanceVectors(t)
	eg := vec["ed25519Grant"].(map[string]any)
	grant := eg["grant"].(map[string]any)
	nowSec, _ := toUnixInt64(eg["nowSec"])

	canon, err := CanonicalJSON(grant)
	if err != nil {
		t.Fatal(err)
	}
	if canon != eg["grantCanonical"].(string) {
		t.Fatalf("canonical mismatch:\n got: %s\nwant: %s", canon, eg["grantCanonical"])
	}

	for _, pub := range []string{eg["hubPubHex"].(string), eg["hubPubPem"].(string)} {
		res := VerifyRelaySessionGrant(
			grant,
			eg["grantSignatureB64u"].(string),
			pub,
			grant["routeId"].(string),
			grant["clientEphemeralPubKey"].(string),
			grant["targetNodePubKey"].(string),
			&nowSec,
		)
		if !res.OK {
			t.Fatalf("grant verify failed (%s): %s", res.Code, res.Error)
		}
	}

	swapRes := VerifyRelaySessionGrant(
		grant,
		eg["grantSignatureB64u"].(string),
		eg["hubPubHex"].(string),
		grant["routeId"].(string),
		strings.Repeat("ff", 32),
		grant["targetNodePubKey"].(string),
		&nowSec,
	)
	if swapRes.OK || swapRes.Code != "MITM_CLIENT_KEY_SWAP" {
		t.Fatalf("expected MITM_CLIENT_KEY_SWAP, got %+v", swapRes)
	}

	wsVec := vec["webrtcSignalEnvelope"].(map[string]any)
	wsEnv := wsVec["envelope"].(map[string]any)
	wsNow, _ := toUnixInt64(wsVec["nowSec"])
	wrOK := VerifyWebRTCSignalEnvelope(
		wsEnv,
		wsVec["signatureB64u"].(string),
		eg["hubPubHex"].(string),
		wsEnv["sessionId"].(string),
		wsVec["sdp"].(string),
		wsVec["expectedFingerprint"].(string),
		&wsNow,
	)
	if !wrOK.OK {
		t.Fatalf("webrtc signal verify failed: %+v", wrOK)
	}
	wrBad := VerifyWebRTCSignalEnvelope(
		wsEnv,
		wsVec["signatureB64u"].(string),
		eg["hubPubHex"].(string),
		wsEnv["sessionId"].(string),
		wsVec["sdp"].(string),
		strings.Repeat("00:", 31)+"00",
		&wsNow,
	)
	if wrBad.OK {
		t.Fatal("expected DTLS fingerprint mismatch to fail")
	}
}

func TestConformanceAESGCMAndWebRTCChunking(t *testing.T) {
	vec := loadConformanceVectors(t)
	af := vec["aesGcmFrame"].(map[string]any)
	c2nKey, _ := hex.DecodeString(af["c2nKeyHex"].(string))
	routeID := af["routeId"].(string)
	ep, _ := toUnixInt64(af["epoch"])
	seq, _ := toUnixInt64(af["seqNo"])
	pt := []byte(af["plaintextUtf8"].(string))

	for _, rawBC := range af["bucketCases"].([]any) {
		bc := rawBC.(map[string]any)
		rawLen, _ := toUnixInt64(bc["rawPayloadLen"])
		expB, _ := toUnixInt64(bc["paddedBucketBytes"])
		if got := SelectPaddingBucket(4 + int(rawLen)); got != int(expB) {
			t.Fatalf("bucket(%d) = %d, want %d", rawLen, got, expB)
		}
	}

	frame, err := EncryptFrame(c2nKey, routeID, RRM1DirC2N, uint32(ep), uint64(seq), pt, RRM1FlagData, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(frame); got != af["frameHex"].(string) {
		t.Fatalf("frameHex mismatch")
	}
	_, dec, err := DecryptFrame(c2nKey, frame, routeID, RRM1DirC2N, uint32(ep), 0)
	if err != nil || string(dec) != af["plaintextUtf8"].(string) {
		t.Fatalf("decrypt mismatch: %s (err=%v)", string(dec), err)
	}

	tampered := append([]byte(nil), frame...)
	tampered[len(tampered)-1] ^= 0x01
	if _, _, err := DecryptFrame(c2nKey, tampered, routeID, RRM1DirC2N, uint32(ep), 0); err == nil {
		t.Fatal("expected GCM auth failure on tampered byte")
	}
	if _, _, err := DecryptFrame(c2nKey, frame, routeID, RRM1DirC2N, uint32(ep), uint64(seq)); err == nil {
		t.Fatal("expected replay detection")
	}

	hsVec := af["handshake"].(map[string]any)
	hsKey, _ := hex.DecodeString(hsVec["handshakeKeyHex"].(string))
	hsCPub, _ := hex.DecodeString(hsVec["clientEphemeralPubHex"].(string))
	hsFrame, err := EncryptFrame(hsKey, routeID, RRM1DirC2N, uint32(ep), 1, []byte(hsVec["plaintextUtf8"].(string)), RRM1FlagHandshake, hsCPub, true)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(hsFrame) != hsVec["frameHex"].(string) {
		t.Fatalf("handshake frameHex mismatch")
	}

	wc := vec["webrtcChunking"].(map[string]any)
	smallRaw, _ := hex.DecodeString(wc["smallRawHex"].(string))
	smallPkts, err := EncodeChunkedFrames(smallRaw, nil)
	if err != nil || len(smallPkts) != 1 || hex.EncodeToString(smallPkts[0]) != wc["smallPacketsHex"].([]any)[0].(string) {
		t.Fatalf("small WebRTC chunk mismatch: err=%v", err)
	}

	expLarge := wc["largePacketsHex"].([]any)
	var re ChunkReassembler
	if p, err := re.Push(mustHex(t, expLarge[2].(string))); err != nil || p != nil {
		t.Fatalf("expected nil on partial chunk 2, err=%v", err)
	}
	if p, err := re.Push(mustHex(t, expLarge[0].(string))); err != nil || p != nil {
		t.Fatalf("expected nil on partial chunk 0, err=%v", err)
	}
	full, err := re.Push(mustHex(t, expLarge[1].(string)))
	if err != nil || full == nil {
		t.Fatalf("expected completed payload on chunk 1, err=%v", err)
	}
	sum := sha256.Sum256(full)
	if hex.EncodeToString(sum[:]) != wc["largeRawSha256Hex"].(string) {
		t.Fatalf("reassembled sha256 mismatch")
	}
	midNum, _ := toUnixInt64(wc["largeMsgId"])
	mid := uint32(midNum)
	reEnc, err := EncodeChunkedFrames(full, &mid)
	if err != nil || len(reEnc) != len(expLarge) {
		t.Fatalf("re-encoded chunk count mismatch: %v", err)
	}
	for i := range reEnc {
		if hex.EncodeToString(reEnc[i]) != expLarge[i].(string) {
			t.Fatalf("large chunk[%d] mismatch", i)
		}
	}
}

func TestHappyEyeballsRTTRaceAndRateLimit429(t *testing.T) {
	ctx := context.Background()
	winner, err := HappyEyeballsRace(
		ctx,
		func(c context.Context) (string, error) {
			timer := time.NewTimer(600 * time.Millisecond)
			defer timer.Stop()
			select {
			case <-timer.C:
				return "v6-slow", nil
			case <-c.Done():
				return "", c.Err()
			}
		},
		func(c context.Context) (string, error) {
			return "v4-fast", nil
		},
		50*time.Millisecond,
		1000*time.Millisecond,
	)
	if err != nil || winner != "v4-fast" {
		t.Fatalf("HappyEyeballs winner = %q, err = %v", winner, err)
	}

	mc, err := NewMeshClient(MeshConfig{
		BaseURL: "https://hub.example",
		Token:   "tok",
		ProbeRelayFn: func(ctx context.Context, cand map[string]any, timeout time.Duration) (time.Duration, error) {
			switch cand["relayId"].(string) {
			case "r1":
				return 140 * time.Millisecond, nil
			case "r2":
				return 15 * time.Millisecond, nil
			default:
				return 90 * time.Millisecond, nil
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mc.Close()

	ranked := mc.RaceCandidateRelays(ctx, []map[string]any{
		{"relayId": "r1", "endpoints": map[string]any{"wss": "wss://r1.example/relay"}},
		{"relayId": "r2", "endpoints": map[string]any{"wss": "wss://r2.example/relay"}},
		{"relayId": "r3", "endpoints": map[string]any{"wss": "wss://r3.example/relay"}},
	}, 300*time.Millisecond)
	if len(ranked) != 3 || ranked[0]["relayId"] != "r2" {
		t.Fatalf("RTT race ranked[0] = %v, want r2", ranked)
	}

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body []any
		_ = json.NewDecoder(r.Body).Decode(&body)
		n := hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if len(body) > 0 && body[0] == "RATE_LIMIT_TEST" && n == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"ok":false,"error":"Token rate limit exceeded","code":"RATE_LIMIT"}`))
			return
		}
		if len(body) > 0 && body[0] == "BACKPRESSURE_TEST" {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"ok":false,"error":"Node backpressure queue full","code":"BACKPRESSURE"}`))
			return
		}
		if len(body) > 0 && body[0] == "DBSIZE" {
			_, _ = w.Write([]byte(`{"ok":true,"result":7}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":"OK"}`))
	}))
	defer srv.Close()

	client, err := New(
		"redrelay://tok123@"+strings.TrimPrefix(srv.URL, "http://")+"/0?insecure=1",
		WithRateLimitBackoff(50, 100),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	if client.ActiveTransportTier() != "TIER4_HUB_HTTPS" {
		t.Fatalf("default tier = %s", client.ActiveTransportTier())
	}
	if res, err := client.Cmd(ctx, "RATE_LIMIT_TEST"); err != nil || res != "OK" {
		t.Fatalf("429 token rate limit retry failed: res=%v err=%v", res, err)
	}
	if hits.Load() != 2 {
		t.Fatalf("hits = %d, want 2", hits.Load())
	}

	hits.Store(0)
	if _, err := client.Cmd(ctx, "BACKPRESSURE_TEST"); err == nil || hits.Load() != 1 {
		t.Fatalf("backpressure 429 must never retry (hits=%d err=%v)", hits.Load(), err)
	}
	if sz, err := client.DBSize(ctx); err != nil || sz != 7 {
		t.Fatalf("DBSize = %d, err = %v", sz, err)
	}
}

func TestMeshWebSocketEndToEndAndMigration(t *testing.T) {
	hubPub, hubPriv, _ := ed25519.GenerateKey(nil)
	hubPubHex := hex.EncodeToString(hubPub)
	nodeKP, _ := GenerateX25519KeyPair()

	mc, err := NewMeshClient(MeshConfig{
		BaseURL:     "http://127.0.0.1",
		Token:       "tok",
		NodeID:      "n1",
		RelayPolicy: "auto",
		Silent:      true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mc.Close()

	routeID1 := strings.Repeat("aa", 16)
	routeID2 := strings.Repeat("bb", 16)
	sessionID := "sess-go-e2e"
	now := time.Now().Unix()

	makeSignedGrant := func(rID string) (map[string]any, string) {
		g := map[string]any{
			"iss":                   RRM1DefaultGrantIssuer,
			"aud":                   RRM1DefaultGrantAud,
			"sessionId":             sessionID,
			"routeId":               rID,
			"clientEphemeralPubKey": mc.PublicKeyHex(),
			"targetNodePubKey":      nodeKP.PublicKeyHex,
			"db":                    0,
			"permissions":           []string{"READ", "WRITE"},
			"keyPrefix":             "",
			"iat":                   now - 1,
			"exp":                   now + 25,
		}
		c, _ := CanonicalJSON(g)
		sig := ed25519.Sign(hubPriv, append([]byte(RRM1GrantDomainPrefix), []byte(c)...))
		return g, base64.RawURLEncoding.EncodeToString(sig)
	}

	wsHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Sec-WebSocket-Key")
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "hijack unsupported", 500)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		sum := sha1.Sum([]byte(key + wsMagicGUID))
		accept := base64.StdEncoding.EncodeToString(sum[:])
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
		_ = rw.Flush()
		ws := &rawWSConn{netConn: conn, br: rw.Reader}
		var nodeSess *MeshSession
		for {
			op, frame, rErr := ws.readFrame()
			if rErr != nil {
				return
			}
			if op != 0x2 {
				continue
			}
			hdr, err := ParseFrameHeader(frame)
			if err != nil {
				return
			}
			if hdr.Flags == RRM1FlagHandshake {
				shared, _ := ComputeX25519SharedSecret(nodeKP.PrivateKey, hdr.ClientEphemeralPubKey)
				hsSalt := sha256.Sum256([]byte(hdr.RouteID + ":handshake"))
				hsKey := HKDFSHA256(shared, hsSalt[:], []byte("redrelay-mesh-v1:handshake"), 32)
				_, _, dErr := DecryptFrame(hsKey, frame, hdr.RouteID, RRM1DirC2N, hdr.Epoch, 0)
				if dErr != nil {
					return
				}
				nodeSess, _ = NewMeshSession("node", hdr.RouteID, sessionID, shared, hdr.Epoch)
				nodeSess.LastAcceptedSeqNo = 1
				tag, _ := ComputeHandshakeConfirmTag(nodeSess.ConfirmKey, hdr.RouteID, sessionID, hdr.ClientEphemeralPubKey, nodeKP.PublicKeyHex, "node")
				ack, _ := nodeSess.EncryptJSON(map[string]any{"type": "mesh_handshake_ack", "confirmTag": tag}, RRM1FlagKeyConfirm, nil)
				_ = ws.writeBinary(ack)
				continue
			}
			if nodeSess == nil {
				return
			}
			_, pt, dErr := nodeSess.Decrypt(frame)
			if dErr != nil {
				return
			}
			var req map[string]any
			_ = json.Unmarshal(pt, &req)
			var resp []byte
			if _, isPipe := req["pipeline"]; isPipe {
				resp, _ = nodeSess.EncryptJSON(map[string]any{"id": req["id"], "ok": true, "results": []any{"OK", 1}}, RRM1FlagData, nil)
			} else {
				resp, _ = nodeSess.EncryptJSON(map[string]any{"id": req["id"], "ok": true, "result": "PONG"}, RRM1FlagData, nil)
			}
			_ = ws.writeBinary(resp)
		}
	})

	relay1 := httptest.NewServer(wsHandler)
	defer relay1.Close()
	relay2 := httptest.NewServer(wsHandler)
	defer relay2.Close()

	g1, sig1 := makeSignedGrant(routeID1)
	wsURL1 := "ws://" + strings.TrimPrefix(relay1.URL, "http://") + "/relay"
	plan := map[string]any{
		"sessionId":        sessionID,
		"routeId":          routeID1,
		"epoch":            1,
		"hubPublicKeyHex":  hubPubHex,
		"targetNodePubKey": nodeKP.PublicKeyHex,
		"grant":            g1,
		"signature":        sig1,
		"tiers": []any{
			map[string]any{
				"mode": "regional_relay",
				"candidates": []any{
					map[string]any{"relayId": "r1", "endpoints": map[string]any{"wss": wsURL1}},
				},
			},
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	connRes, err := mc.ConnectWithPlan(ctx, plan)
	if err != nil || connRes["tier"] != 3 || mc.ActiveTransportTier() != "TIER3_REGIONAL_RELAY" {
		t.Fatalf("ConnectWithPlan = %+v, err = %v", connRes, err)
	}
	cmdRes, err := mc.SendCommand(ctx, []any{"PING"})
	if err != nil || cmdRes["result"] != "PONG" {
		t.Fatalf("SendCommand = %+v, err = %v", cmdRes, err)
	}
	pipeRes, err := mc.SendPipeline(ctx, [][]any{{"SET", "a", "1"}, {"INCR", "n"}}, false)
	if err != nil || len(pipeRes["results"].([]any)) != 2 {
		t.Fatalf("SendPipeline = %+v, err = %v", pipeRes, err)
	}

	g2, sig2 := makeSignedGrant(routeID2)
	wsURL2 := "ws://" + strings.TrimPrefix(relay2.URL, "http://") + "/relay"
	migRes, err := mc.MigrateTo(ctx, map[string]any{
		"tier":          3,
		"newRouteId":    routeID2,
		"relayId":       "r2",
		"relayEndpoint": wsURL2,
		"epoch":         2,
		"grant":         g2,
		"signature":     sig2,
		"deadlineMs":    450,
	})
	if err != nil || migRes["relayId"] != "r2" {
		t.Fatalf("MigrateTo = %+v, err = %v", migRes, err)
	}
	afterMig, err := mc.SendCommand(ctx, []any{"PING"})
	if err != nil || afterMig["result"] != "PONG" {
		t.Fatalf("post-migrate SendCommand = %+v, err = %v", afterMig, err)
	}
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
