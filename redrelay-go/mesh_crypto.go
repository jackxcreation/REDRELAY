package redrelay

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RRM1 protocol constants matching Node.js redrelay-sdk, redrelay-py, and redrelay-java.
const (
	RRM1Magic               = "RRM1"
	RRM1Version             = byte(1)
	RRM1FlagData            = byte(0x01)
	RRM1FlagHandshake       = byte(0x02)
	RRM1FlagKeyConfirm      = byte(0x03)
	RRM1FlagClose           = byte(0x04)
	RRM1DirC2N              = byte(0x01)
	RRM1DirN2C              = byte(0x02)
	RRM1HeaderBytes         = 50
	RRM1TagBytes            = 16
	RRM1RouteIDBytes        = 16
	RRM1X25519KeyBytes      = 32
	RRM1LargeFrameStep      = 4096
	RRM1MaxPlaintextBytes   = 2 * 1024 * 1024
	RRM1MaxWireFrameBytes   = RRM1HeaderBytes + RRM1X25519KeyBytes + RRM1MaxPlaintextBytes + RRM1LargeFrameStep
	RRM1DefaultGrantIssuer  = "redrelay-hub"
	RRM1DefaultGrantAud     = "redrelay-mesh"
	RRM1MaxGrantTTLSeconds  = int64(30)
	RRM1GrantDomainPrefix   = "REDRELAY-MESH-GRANT-V1\n"
	RRM1WebRTCDomainPrefix  = "REDRELAY-WEBRTC-SIGNAL-V1\n"
)

var (
	rrm1PaddingBuckets = []int{256, 1024, 4096, 16384}
	rrm1Zero32         = make([]byte, 32)
	rrm1Hex32Re        = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	rrm1RouteHexRe     = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)
	rrm1B64uRe         = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	rrm1DtlsFpRe       = regexp.MustCompile(`^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$`)
	rrm1SdpFpRe        = regexp.MustCompile(`(?m)^a=fingerprint:sha-256\s+([0-9a-fA-F:]{95})\s*$`)
	ed25519SPKIPrefix  = []byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}
)

// MeshCryptoError reports a cryptographic, MITM, tampering, or replay failure.
type MeshCryptoError struct {
	Code    string
	Message string
}

func (e *MeshCryptoError) Error() string {
	return fmt.Sprintf("redrelay-mesh [%s]: %s", e.Code, e.Message)
}

// X25519KeyPair holds an ephemeral raw 32-byte X25519 key pair.
type X25519KeyPair struct {
	PrivateKey   []byte
	PublicKey    []byte
	PublicKeyHex string
}

// SessionKeys holds the HKDF-SHA256 derived directional session keys.
type SessionKeys struct {
	RouteID    string
	SessionID  string
	Salt       []byte
	C2NKey     []byte
	N2CKey     []byte
	ConfirmKey []byte
}

// FrameHeader represents the authenticated cleartext header of an RRM1 frame.
type FrameHeader struct {
	Version               byte
	Flags                 byte
	RouteID               string
	Direction             byte
	Epoch                 uint32
	SeqNo                 uint64
	Tag                   []byte
	ClientEphemeralPubKey string
	Ciphertext            []byte
}

// GenerateX25519KeyPair generates an ephemeral X25519 key pair.
func GenerateX25519KeyPair() (*X25519KeyPair, error) {
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	pubBytes := priv.PublicKey().Bytes()
	return &X25519KeyPair{
		PrivateKey:   priv.Bytes(),
		PublicKey:    pubBytes,
		PublicKeyHex: hex.EncodeToString(pubBytes),
	}, nil
}

// DecodeRaw32 decodes 32 raw bytes or a 64-char hex string.
func DecodeRaw32(input any, label string) ([]byte, error) {
	switch v := input.(type) {
	case []byte:
		if len(v) != 32 {
			return nil, fmt.Errorf("%s must be 32 raw bytes", label)
		}
		out := make([]byte, 32)
		copy(out, v)
		return out, nil
	case string:
		s := strings.TrimSpace(v)
		if !rrm1Hex32Re.MatchString(s) {
			return nil, fmt.Errorf("%s must be 64 hex characters", label)
		}
		return hex.DecodeString(s)
	default:
		return nil, fmt.Errorf("%s must be []byte or hex string", label)
	}
}

// X25519PublicFromPrivate derives the 32-byte raw X25519 public key from a raw private key.
func X25519PublicFromPrivate(rawPriv any) ([]byte, error) {
	privBytes, err := DecodeRaw32(rawPriv, "x25519 privateKey")
	if err != nil {
		return nil, err
	}
	priv, err := ecdh.X25519().NewPrivateKey(privBytes)
	if err != nil {
		return nil, err
	}
	return priv.PublicKey().Bytes(), nil
}

// ComputeX25519SharedSecret computes ECDH and rejects RFC 7748 all-zero low-order secrets.
func ComputeX25519SharedSecret(rawPriv, rawPeerPub any) ([]byte, error) {
	privBytes, err := DecodeRaw32(rawPriv, "x25519 privateKey")
	if err != nil {
		return nil, err
	}
	pubBytes, err := DecodeRaw32(rawPeerPub, "x25519 peerPublicKey")
	if err != nil {
		return nil, err
	}
	priv, err := ecdh.X25519().NewPrivateKey(privBytes)
	if err != nil {
		return nil, &MeshCryptoError{Code: "ALL_ZERO_SECRET", Message: err.Error()}
	}
	peer, err := ecdh.X25519().NewPublicKey(pubBytes)
	if err != nil {
		return nil, &MeshCryptoError{Code: "ALL_ZERO_SECRET", Message: err.Error()}
	}
	secret, err := priv.ECDH(peer)
	if err != nil {
		return nil, &MeshCryptoError{Code: "ALL_ZERO_SECRET", Message: "Invalid X25519 shared secret (low-order point rejected)"}
	}
	if len(secret) != 32 || subtle.ConstantTimeCompare(secret, rrm1Zero32) == 1 {
		return nil, &MeshCryptoError{Code: "ALL_ZERO_SECRET", Message: "All-zero X25519 shared secret rejected"}
	}
	return secret, nil
}

// HKDFSHA256 derives key material per RFC 5869 using SHA-256.
func HKDFSHA256(ikm, salt, info []byte, length int) []byte {
	effSalt := salt
	if len(effSalt) == 0 {
		effSalt = rrm1Zero32
	}
	ext := hmac.New(sha256.New, effSalt)
	ext.Write(ikm)
	prk := ext.Sum(nil)

	okm := make([]byte, 0, length)
	var prev []byte
	counter := byte(1)
	for len(okm) < length {
		h := hmac.New(sha256.New, prk)
		h.Write(prev)
		h.Write(info)
		h.Write([]byte{counter})
		prev = h.Sum(nil)
		okm = append(okm, prev...)
		counter++
	}
	return okm[:length]
}

// NormalizeRouteID decodes a 32-hex-char route ID into 16 bytes.
func NormalizeRouteID(routeID string) ([]byte, error) {
	s := strings.ToLower(strings.TrimSpace(routeID))
	if !rrm1RouteHexRe.MatchString(s) {
		return nil, errors.New("routeId must be 32 hex chars (16 bytes)")
	}
	return hex.DecodeString(s)
}

// DeriveSessionKeys derives c2n, n2c, and confirmation keys from a shared secret.
func DeriveSessionKeys(sharedSecret any, routeID, sessionID string) (*SessionKeys, error) {
	ss, err := DecodeRaw32(sharedSecret, "sharedSecret")
	if err != nil {
		return nil, err
	}
	if subtle.ConstantTimeCompare(ss, rrm1Zero32) == 1 {
		return nil, &MeshCryptoError{Code: "ALL_ZERO_SECRET", Message: "All-zero shared secret rejected"}
	}
	routeBytes, err := NormalizeRouteID(routeID)
	if err != nil {
		return nil, err
	}
	routeHex := hex.EncodeToString(routeBytes)
	sid := strings.TrimSpace(sessionID)
	if sid == "" {
		return nil, errors.New("sessionId is required for key derivation")
	}
	sum := sha256.Sum256([]byte(routeHex + ":" + sid))
	salt := sum[:]
	return &SessionKeys{
		RouteID:    routeHex,
		SessionID:  sid,
		Salt:       append([]byte(nil), salt...),
		C2NKey:     HKDFSHA256(ss, salt, []byte("redrelay-mesh-v1:client->node"), 32),
		N2CKey:     HKDFSHA256(ss, salt, []byte("redrelay-mesh-v1:node->client"), 32),
		ConfirmKey: HKDFSHA256(ss, salt, []byte("redrelay-mesh-v1:key-confirm"), 32),
	}, nil
}

// ComputeHandshakeConfirmTag computes the HMAC-SHA256 handshake confirmation tag.
func ComputeHandshakeConfirmTag(confirmKey any, routeID, sessionID string, clientPub, nodePub any, role string) (string, error) {
	ck, err := DecodeRaw32(confirmKey, "confirmKey")
	if err != nil {
		return "", err
	}
	routeBytes, err := NormalizeRouteID(routeID)
	if err != nil {
		return "", err
	}
	cBytes, err := DecodeRaw32(clientPub, "clientEphemeralPubKey")
	if err != nil {
		return "", err
	}
	nBytes, err := DecodeRaw32(nodePub, "targetNodePubKey")
	if err != nil {
		return "", err
	}
	label := "node-ready"
	if role == "client" {
		label = "client-confirm"
	}
	msg := fmt.Sprintf("%s:%s:%s:%s:%s", label, hex.EncodeToString(routeBytes), sessionID, hex.EncodeToString(cBytes), hex.EncodeToString(nBytes))
	mac := hmac.New(sha256.New, ck)
	mac.Write([]byte(msg))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

// VerifyHandshakeConfirmTag verifies an HMAC-SHA256 handshake confirmTag in constant time.
func VerifyHandshakeConfirmTag(expectedHex string, confirmKey any, routeID, sessionID string, clientPub, nodePub any, role string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(expectedHex))
	if !rrm1Hex32Re.MatchString(trimmed) {
		return false
	}
	actual, err := ComputeHandshakeConfirmTag(confirmKey, routeID, sessionID, clientPub, nodePub, role)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(strings.ToLower(actual)), []byte(trimmed)) == 1
}

// CanonicalJSON produces deterministic sorted-key JSON matching Node/Python/Java canonicalization.
func CanonicalJSON(v any) (string, error) {
	var buf bytes.Buffer
	if err := writeCanonicalJSON(&buf, v); err != nil {
		return "", err
	}
	return buf.String(), nil
}

func marshalStringNoEscape(buf *bytes.Buffer, s string) error {
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return err
	}
	buf.Write(bytes.TrimSuffix(tmp.Bytes(), []byte("\n")))
	return nil
}

func writeCanonicalJSON(buf *bytes.Buffer, v any) error {
	switch t := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if t {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case string:
		return marshalStringNoEscape(buf, t)
	case json.Number:
		buf.WriteString(t.String())
	case int:
		buf.WriteString(strconv.Itoa(t))
	case int64:
		buf.WriteString(strconv.FormatInt(t, 10))
	case int32:
		buf.WriteString(strconv.FormatInt(int64(t), 10))
	case uint64:
		buf.WriteString(strconv.FormatUint(t, 10))
	case uint32:
		buf.WriteString(strconv.FormatUint(uint64(t), 10))
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) {
			return errors.New("canonical json: non-finite float")
		}
		if t == math.Trunc(t) && math.Abs(t) < 1e15 {
			buf.WriteString(strconv.FormatInt(int64(t), 10))
		} else {
			buf.WriteString(strconv.FormatFloat(t, 'f', -1, 64))
		}
	case []any:
		buf.WriteByte('[')
		for i, item := range t {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonicalJSON(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case []string:
		buf.WriteByte('[')
		for i, item := range t {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := marshalStringNoEscape(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := marshalStringNoEscape(buf, k); err != nil {
				return err
			}
			buf.WriteByte(':')
			if err := writeCanonicalJSON(buf, t[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		dec := json.NewDecoder(bytes.NewReader(b))
		dec.UseNumber()
		var generic any
		if err := dec.Decode(&generic); err != nil {
			return err
		}
		return writeCanonicalJSON(buf, generic)
	}
	return nil
}

// LoadEd25519PublicKey loads a raw 32-byte hex or SPKI PEM Ed25519 public key.
func LoadEd25519PublicKey(keyInput string) ed25519.PublicKey {
	s := strings.TrimSpace(keyInput)
	if s == "" {
		return nil
	}
	if rrm1Hex32Re.MatchString(s) {
		raw, err := hex.DecodeString(s)
		if err == nil && len(raw) == ed25519.PublicKeySize {
			return ed25519.PublicKey(raw)
		}
		return nil
	}
	if strings.Contains(s, "-----BEGIN") {
		norm := strings.ReplaceAll(s, `\n`, "\n")
		block, _ := pem.Decode([]byte(norm))
		if block != nil && len(block.Bytes) == 44 && bytes.HasPrefix(block.Bytes, ed25519SPKIPrefix) {
			return ed25519.PublicKey(block.Bytes[12:])
		}
	}
	return nil
}

// VerifyEd25519Signature verifies a base64url Ed25519 signature over message.
func VerifyEd25519Signature(hubPublicKey string, message []byte, sigB64u string) bool {
	pub := LoadEd25519PublicKey(hubPublicKey)
	if pub == nil || !rrm1B64uRe.MatchString(sigB64u) {
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigB64u)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(pub, message, sig)
}

func toUnixInt64(v any) (int64, bool) {
	switch t := v.(type) {
	case int64:
		return t, true
	case int:
		return int64(t), true
	case float64:
		return int64(t), true
	case json.Number:
		n, err := t.Int64()
		return n, err == nil
	default:
		return 0, false
	}
}

// GrantVerifyResult holds the verification outcome for Hub grants and WebRTC signals.
type GrantVerifyResult struct {
	OK    bool
	Code  string
	Error string
}

// VerifyRelaySessionGrant verifies a Hub Ed25519-signed RelaySessionGrant and MITM bindings.
func VerifyRelaySessionGrant(
	grant map[string]any,
	sigB64u string,
	hubPublicKey string,
	expectedRouteID string,
	expectedClientPubKey string,
	expectedNodePubKey string,
	nowSecOverride *int64,
) GrantVerifyResult {
	if grant == nil {
		return GrantVerifyResult{Code: "GRANT_INVALID", Error: "Grant missing"}
	}
	if LoadEd25519PublicKey(hubPublicKey) == nil {
		return GrantVerifyResult{Code: "NO_HUB_KEY", Error: "Invalid Ed25519 Hub public key"}
	}
	canon, err := CanonicalJSON(grant)
	if err != nil {
		return GrantVerifyResult{Code: "GRANT_INVALID", Error: err.Error()}
	}
	signingInput := append([]byte(RRM1GrantDomainPrefix), []byte(canon)...)
	if !VerifyEd25519Signature(hubPublicKey, signingInput, sigB64u) {
		return GrantVerifyResult{Code: "MITM_BAD_SIGNATURE", Error: "RelaySessionGrant Ed25519 signature invalid"}
	}
	if stringField(grant, "iss") != RRM1DefaultGrantIssuer {
		return GrantVerifyResult{Code: "BAD_ISSUER", Error: "Invalid issuer"}
	}
	if stringField(grant, "aud") != RRM1DefaultGrantAud {
		return GrantVerifyResult{Code: "BAD_AUDIENCE", Error: "Invalid audience"}
	}
	nowSec := time.Now().Unix()
	if nowSecOverride != nil {
		nowSec = *nowSecOverride
	}
	iat, okIat := toUnixInt64(grant["iat"])
	exp, okExp := toUnixInt64(grant["exp"])
	if !okIat || !okExp {
		return GrantVerifyResult{Code: "BAD_TIMESTAMPS", Error: "Missing timestamps"}
	}
	if nowSec >= exp+5 {
		return GrantVerifyResult{Code: "GRANT_EXPIRED", Error: "Grant expired"}
	}
	if iat > nowSec+5 {
		return GrantVerifyResult{Code: "GRANT_NOT_YET_VALID", Error: "Grant not yet valid"}
	}
	if exp-iat > RRM1MaxGrantTTLSeconds+5 {
		return GrantVerifyResult{Code: "GRANT_TTL_TOO_LONG", Error: "Grant TTL too long"}
	}
	if expectedRouteID != "" && !strings.EqualFold(expectedRouteID, stringField(grant, "routeId")) {
		return GrantVerifyResult{Code: "MITM_ROUTE_MISMATCH", Error: "RouteId mismatch"}
	}
	if expectedClientPubKey != "" {
		raw, err := DecodeRaw32(expectedClientPubKey, "expectedClientPubKey")
		if err != nil || !strings.EqualFold(hex.EncodeToString(raw), stringField(grant, "clientEphemeralPubKey")) {
			return GrantVerifyResult{Code: "MITM_CLIENT_KEY_SWAP", Error: "Client pubkey mismatch (MITM blocked)"}
		}
	}
	if expectedNodePubKey != "" {
		raw, err := DecodeRaw32(expectedNodePubKey, "expectedNodePubKey")
		if err != nil || !strings.EqualFold(hex.EncodeToString(raw), stringField(grant, "targetNodePubKey")) {
			return GrantVerifyResult{Code: "MITM_NODE_KEY_SWAP", Error: "Node pubkey mismatch (MITM blocked)"}
		}
	}
	return GrantVerifyResult{OK: true, Code: "OK"}
}

// NormalizeDtlsFingerprint validates and lower-cases a colon-separated SHA-256 DTLS fingerprint.
func NormalizeDtlsFingerprint(raw string) string {
	clean := strings.ToLower(regexp.MustCompile(`(?i)^sha-256\s+`).ReplaceAllString(strings.TrimSpace(raw), ""))
	if !rrm1DtlsFpRe.MatchString(clean) {
		return ""
	}
	return clean
}

// ExtractDtlsFingerprintFromSdp extracts a=fingerprint:sha-256 from SDP text.
func ExtractDtlsFingerprintFromSdp(sdp string) string {
	m := rrm1SdpFpRe.FindStringSubmatch(sdp)
	if len(m) < 2 {
		return ""
	}
	return NormalizeDtlsFingerprint(m[1])
}

// VerifyWebRTCSignalEnvelope verifies a Hub-signed REDRELAY-WEBRTC-SIGNAL-V1 envelope + DTLS lock.
func VerifyWebRTCSignalEnvelope(
	envelope map[string]any,
	sigB64u string,
	hubPublicKey string,
	expectedSessionID string,
	sdp string,
	expectedFingerprint string,
	nowSecOverride *int64,
) GrantVerifyResult {
	if envelope == nil {
		return GrantVerifyResult{Code: "ENVELOPE_INVALID", Error: "Missing signaling envelope"}
	}
	if LoadEd25519PublicKey(hubPublicKey) == nil {
		return GrantVerifyResult{Code: "NO_HUB_KEY", Error: "Invalid Hub Ed25519 key"}
	}
	canon, err := CanonicalJSON(envelope)
	if err != nil {
		return GrantVerifyResult{Code: "ENVELOPE_INVALID", Error: err.Error()}
	}
	signingInput := append([]byte(RRM1WebRTCDomainPrefix), []byte(canon)...)
	if !VerifyEd25519Signature(hubPublicKey, signingInput, sigB64u) {
		return GrantVerifyResult{Code: "MITM_BAD_SIGNAL_SIG", Error: "WebRTC signaling envelope signature failed"}
	}
	nowSec := time.Now().Unix()
	if nowSecOverride != nil {
		nowSec = *nowSecOverride
	}
	exp, okExp := toUnixInt64(envelope["exp"])
	if !okExp || nowSec > exp+2 {
		return GrantVerifyResult{Code: "SIGNAL_EXPIRED", Error: "WebRTC signaling envelope expired"}
	}
	if expectedSessionID != "" && stringField(envelope, "sessionId") != expectedSessionID {
		return GrantVerifyResult{Code: "SESSION_MISMATCH", Error: "Session mismatch"}
	}
	envFp := stringField(envelope, "dtlsFingerprint")
	if sdp != "" {
		sum := sha256.Sum256([]byte(sdp))
		sdpHash := hex.EncodeToString(sum[:])
		if envHash := stringField(envelope, "sdpSha256"); envHash != "" && !strings.EqualFold(sdpHash, envHash) {
			return GrantVerifyResult{Code: "MITM_SDP_TAMPERED", Error: "SDP hash mismatch"}
		}
		if sdpFp := ExtractDtlsFingerprintFromSdp(sdp); envFp != "" && sdpFp != "" &&
			!strings.EqualFold(strings.ReplaceAll(envFp, ":", ""), strings.ReplaceAll(sdpFp, ":", "")) {
			return GrantVerifyResult{Code: "MITM_DTLS_MISMATCH", Error: "SDP DTLS fingerprint mismatch"}
		}
	}
	if expectedFingerprint != "" {
		expFp := NormalizeDtlsFingerprint(expectedFingerprint)
		if expFp == "" || envFp == "" ||
			!strings.EqualFold(strings.ReplaceAll(expFp, ":", ""), strings.ReplaceAll(envFp, ":", "")) {
			return GrantVerifyResult{Code: "MITM_DTLS_MISMATCH", Error: "DTLS fingerprint mismatch"}
		}
	}
	return GrantVerifyResult{OK: true, Code: "OK"}
}

// SelectPaddingBucket returns the fixed bucket size (256B, 1KB, 4KB, 16KB, or 4KB multiple).
func SelectPaddingBucket(totalLen int) int {
	for _, b := range rrm1PaddingBuckets {
		if totalLen <= b {
			return b
		}
	}
	return ((totalLen + RRM1LargeFrameStep - 1) / RRM1LargeFrameStep) * RRM1LargeFrameStep
}

// PadPayload length-prefixes and pads payload into a fixed size bucket.
func PadPayload(payload []byte, deterministicZeroPad bool) ([]byte, error) {
	if len(payload) > RRM1MaxPlaintextBytes {
		return nil, errors.New("payload exceeds RRM1 max plaintext size")
	}
	minLen := 4 + len(payload)
	bucket := SelectPaddingBucket(minLen)
	out := make([]byte, bucket)
	binary.BigEndian.PutUint32(out[0:4], uint32(len(payload)))
	copy(out[4:], payload)
	if !deterministicZeroPad && bucket > minLen {
		if _, err := rand.Read(out[minLen:]); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// UnpadPayload strips bucket padding from a decrypted RRM1 plaintext buffer.
func UnpadPayload(padded []byte) ([]byte, error) {
	if len(padded) < 4 {
		return nil, errors.New("truncated padded payload")
	}
	n := int(binary.BigEndian.Uint32(padded[0:4]))
	if n < 0 || n > RRM1MaxPlaintextBytes || 4+n > len(padded) {
		return nil, fmt.Errorf("invalid padded payload length: %d", n)
	}
	out := make([]byte, n)
	copy(out, padded[4:4+n])
	return out, nil
}

// BuildNonce constructs the deterministic 12-byte AES-GCM nonce: dir(1) + epoch(3) + seqNo(8).
func BuildNonce(dirByte byte, epoch uint32, seqNo uint64) []byte {
	nonce := make([]byte, 12)
	nonce[0] = dirByte
	nonce[1] = byte((epoch >> 16) & 0xFF)
	nonce[2] = byte((epoch >> 8) & 0xFF)
	nonce[3] = byte(epoch & 0xFF)
	binary.BigEndian.PutUint64(nonce[4:12], seqNo)
	return nonce
}

// DirectionLabel maps direction wire byte (0x01/0x02) to canonical AAD label ("c2n"/"n2c").
func DirectionLabel(dirByte byte) string {
	if dirByte == RRM1DirC2N {
		return "c2n"
	}
	return "n2c"
}

// BuildAAD constructs the authenticated AAD string for RRM1 AES-GCM verification.
func BuildAAD(routeHex string, dirByte byte, seqNo uint64, clientPubHex string) []byte {
	dirLabel := DirectionLabel(dirByte)
	if clientPubHex != "" {
		return []byte(fmt.Sprintf("%s|%s|%s|%d|%s", RRM1Magic, routeHex, dirLabel, seqNo, strings.ToLower(clientPubHex)))
	}
	return []byte(fmt.Sprintf("%s|%s|%s|%d", RRM1Magic, routeHex, dirLabel, seqNo))
}

// ParseFrameHeader parses an RRM1 binary wire frame without authenticating ciphertext.
func ParseFrameHeader(frame []byte) (*FrameHeader, error) {
	if len(frame) < RRM1HeaderBytes+rrm1PaddingBuckets[0] {
		return nil, errors.New("RRM1 frame too short")
	}
	if string(frame[0:4]) != RRM1Magic {
		return nil, errors.New("invalid RRM1 magic")
	}
	if frame[4] != RRM1Version {
		return nil, fmt.Errorf("unsupported RRM1 version: %d", frame[4])
	}
	flags := frame[5]
	if flags < RRM1FlagData || flags > RRM1FlagClose {
		return nil, errors.New("invalid RRM1 flags")
	}
	dirByte := frame[22]
	if dirByte != RRM1DirC2N && dirByte != RRM1DirN2C {
		return nil, errors.New("invalid RRM1 direction byte")
	}
	epoch := (uint32(frame[23]) << 16) | (uint32(frame[24]) << 8) | uint32(frame[25])
	seqNo := binary.BigEndian.Uint64(frame[26:34])
	tag := make([]byte, RRM1TagBytes)
	copy(tag, frame[34:50])

	ctOff := RRM1HeaderBytes
	var cPubHex string
	if flags == RRM1FlagHandshake {
		if len(frame) < RRM1HeaderBytes+RRM1X25519KeyBytes+rrm1PaddingBuckets[0] {
			return nil, errors.New("handshake RRM1 frame truncated")
		}
		cPubHex = hex.EncodeToString(frame[RRM1HeaderBytes : RRM1HeaderBytes+RRM1X25519KeyBytes])
		ctOff = RRM1HeaderBytes + RRM1X25519KeyBytes
	}
	ct := make([]byte, len(frame)-ctOff)
	copy(ct, frame[ctOff:])
	return &FrameHeader{
		Version:               frame[4],
		Flags:                 flags,
		RouteID:               hex.EncodeToString(frame[6:22]),
		Direction:             dirByte,
		Epoch:                 epoch,
		SeqNo:                 seqNo,
		Tag:                   tag,
		ClientEphemeralPubKey: cPubHex,
		Ciphertext:            ct,
	}, nil
}

// EncryptFrame encrypts and bucket-pads plaintext into an RRM1 AES-256-GCM wire frame.
func EncryptFrame(
	key []byte,
	routeID string,
	dirByte byte,
	epoch uint32,
	seqNo uint64,
	plaintext []byte,
	flags byte,
	clientEphemeralPub []byte,
	deterministicZeroPad bool,
) ([]byte, error) {
	if len(key) != 32 {
		return nil, errors.New("AES-256-GCM key must be 32 bytes")
	}
	routeBytes, err := NormalizeRouteID(routeID)
	if err != nil {
		return nil, err
	}
	routeHex := hex.EncodeToString(routeBytes)

	var cPubHex string
	if flags == RRM1FlagHandshake {
		if len(clientEphemeralPub) != 32 {
			return nil, errors.New("clientEphemeralPub must be 32 bytes for FLAG_HANDSHAKE")
		}
		cPubHex = hex.EncodeToString(clientEphemeralPub)
	}
	padded, err := PadPayload(plaintext, deterministicZeroPad)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := BuildNonce(dirByte, epoch, seqNo)
	aad := BuildAAD(routeHex, dirByte, seqNo, cPubHex)
	sealed := gcm.Seal(nil, nonce, padded, aad)
	ctLen := len(sealed) - RRM1TagBytes

	cPubLen := 0
	if flags == RRM1FlagHandshake {
		cPubLen = 32
	}
	out := make([]byte, RRM1HeaderBytes+cPubLen+ctLen)
	copy(out[0:4], []byte(RRM1Magic))
	out[4] = RRM1Version
	out[5] = flags
	copy(out[6:22], routeBytes)
	out[22] = dirByte
	out[23] = byte((epoch >> 16) & 0xFF)
	out[24] = byte((epoch >> 8) & 0xFF)
	out[25] = byte(epoch & 0xFF)
	binary.BigEndian.PutUint64(out[26:34], seqNo)
	copy(out[34:50], sealed[ctLen:])
	if cPubLen > 0 {
		copy(out[RRM1HeaderBytes:RRM1HeaderBytes+cPubLen], clientEphemeralPub)
	}
	copy(out[RRM1HeaderBytes+cPubLen:], sealed[:ctLen])
	return out, nil
}

// DecryptFrame verifies routeId, direction, epoch, strict seqNo > lastAcceptedSeqNo, and GCM tag.
func DecryptFrame(
	key []byte,
	frame []byte,
	expectedRouteID string,
	expectedDir byte,
	expectedEpoch uint32,
	lastAcceptedSeqNo uint64,
) (*FrameHeader, []byte, error) {
	if len(key) != 32 {
		return nil, nil, errors.New("AES-256-GCM key must be 32 bytes")
	}
	hdr, err := ParseFrameHeader(frame)
	if err != nil {
		return nil, nil, err
	}
	if expectedRouteID != "" && !strings.EqualFold(expectedRouteID, hdr.RouteID) {
		return nil, nil, &MeshCryptoError{Code: "ROUTE_MISMATCH", Message: "Route ID mismatch"}
	}
	if expectedDir != 0 && hdr.Direction != expectedDir {
		return nil, nil, &MeshCryptoError{Code: "DIRECTION_MISMATCH", Message: "Direction mismatch"}
	}
	if expectedEpoch != 0 && hdr.Epoch != expectedEpoch {
		return nil, nil, &MeshCryptoError{Code: "EPOCH_MISMATCH", Message: "Epoch mismatch"}
	}
	if hdr.SeqNo <= lastAcceptedSeqNo {
		return nil, nil, &MeshCryptoError{Code: "REPLAY_DETECTED", Message: "Replay/reorder detected"}
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, err
	}
	nonce := BuildNonce(hdr.Direction, hdr.Epoch, hdr.SeqNo)
	aad := BuildAAD(hdr.RouteID, hdr.Direction, hdr.SeqNo, hdr.ClientEphemeralPubKey)
	ctPlusTag := make([]byte, len(hdr.Ciphertext)+len(hdr.Tag))
	copy(ctPlusTag, hdr.Ciphertext)
	copy(ctPlusTag[len(hdr.Ciphertext):], hdr.Tag)

	padded, err := gcm.Open(nil, nonce, ctPlusTag, aad)
	if err != nil {
		return nil, nil, &MeshCryptoError{Code: "GCM_AUTH_FAIL", Message: "AES-256-GCM authentication failed"}
	}
	pt, err := UnpadPayload(padded)
	if err != nil {
		return nil, nil, &MeshCryptoError{Code: "UNPAD_FAIL", Message: err.Error()}
	}
	return hdr, pt, nil
}

// MeshSession tracks directional E2EE state with strict monotonic seqNo enforcement.
type MeshSession struct {
	mu                sync.Mutex
	Role              string
	RouteID           string
	SessionID         string
	Epoch             uint32
	C2NKey            []byte
	N2CKey            []byte
	ConfirmKey        []byte
	SendDir           byte
	RecvDir           byte
	SendKey           []byte
	RecvKey           []byte
	SendSeqNo         uint64
	LastAcceptedSeqNo uint64
	Closed            bool
}

// NewMeshSession creates a new client or node MeshSession from an ECDH shared secret.
func NewMeshSession(role, routeID, sessionID string, sharedSecret []byte, epoch uint32) (*MeshSession, error) {
	if role != "client" && role != "node" {
		return nil, errors.New("role must be client or node")
	}
	if epoch < 1 {
		epoch = 1
	} else if epoch > 0xFFFFFF {
		epoch = 0xFFFFFF
	}
	keys, err := DeriveSessionKeys(sharedSecret, routeID, sessionID)
	if err != nil {
		return nil, err
	}
	sendDir, recvDir := RRM1DirC2N, RRM1DirN2C
	sendKey, recvKey := keys.C2NKey, keys.N2CKey
	if role == "node" {
		sendDir, recvDir = RRM1DirN2C, RRM1DirC2N
		sendKey, recvKey = keys.N2CKey, keys.C2NKey
	}
	return &MeshSession{
		Role:       role,
		RouteID:    keys.RouteID,
		SessionID:  keys.SessionID,
		Epoch:      epoch,
		C2NKey:     keys.C2NKey,
		N2CKey:     keys.N2CKey,
		ConfirmKey: keys.ConfirmKey,
		SendDir:    sendDir,
		RecvDir:    recvDir,
		SendKey:    sendKey,
		RecvKey:    recvKey,
	}, nil
}

// EncryptJSON marshals obj and encrypts it as a monotonically sequenced RRM1 frame.
func (s *MeshSession) EncryptJSON(obj any, flags byte, clientPub []byte) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Closed {
		return nil, &MeshCryptoError{Code: "SESSION_CLOSED", Message: "MeshSession is closed"}
	}
	pt, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	s.SendSeqNo++
	return EncryptFrame(s.SendKey, s.RouteID, s.SendDir, s.Epoch, s.SendSeqNo, pt, flags, clientPub, false)
}

// Decrypt validates and decrypts an inbound RRM1 frame and advances LastAcceptedSeqNo.
func (s *MeshSession) Decrypt(frame []byte) (*FrameHeader, []byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Closed {
		return nil, nil, &MeshCryptoError{Code: "SESSION_CLOSED", Message: "MeshSession is closed"}
	}
	hdr, pt, err := DecryptFrame(s.RecvKey, frame, s.RouteID, s.RecvDir, s.Epoch, s.LastAcceptedSeqNo)
	if err != nil {
		return nil, nil, err
	}
	s.LastAcceptedSeqNo = hdr.SeqNo
	return hdr, pt, nil
}

// Close zeros directional key material and marks the session closed.
func (s *MeshSession) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Closed = true
	for i := range s.C2NKey {
		s.C2NKey[i] = 0
	}
	for i := range s.N2CKey {
		s.N2CKey[i] = 0
	}
	for i := range s.ConfirmKey {
		s.ConfirmKey[i] = 0
	}
}
