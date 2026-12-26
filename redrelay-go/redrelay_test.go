package redrelay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Offline tests only: URI parsing/masking/validation, plus a local
// httptest hub for the wire format. No network, no real token.

func TestParseURIBasic(t *testing.T) {
	cfg, err := ParseURI("redrelay://secret-token@hub.example.com/2?node=node-1&app=myapp&consistency=fast")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Token != "secret-token" {
		t.Errorf("token = %q", cfg.Token)
	}
	if cfg.BaseURL != "https://hub.example.com" {
		t.Errorf("base = %q, want HTTPS for a remote hub", cfg.BaseURL)
	}
	if cfg.DB != 2 || cfg.NodeID != "node-1" || cfg.App != "myapp" || cfg.Consistency != "fast" {
		t.Errorf("cfg = %+v", cfg)
	}
}

func TestParseURIDefaults(t *testing.T) {
	cfg, err := ParseURI("redrelay://tok@/0")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BaseURL != DefaultHub {
		t.Errorf("base = %q, want default hub %q", cfg.BaseURL, DefaultHub)
	}
	if cfg.DB != 0 || cfg.Consistency != "strong" || cfg.App != DefaultAppName {
		t.Errorf("cfg = %+v", cfg)
	}

	cfg, err = ParseURI("redrelays://tok@hub.example.com")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BaseURL != "https://hub.example.com" || cfg.DB != 0 {
		t.Errorf("cfg = %+v", cfg)
	}
}

func TestParseURILocalhostHTTP(t *testing.T) {
	for _, uri := range []string{
		"redrelay://tok@localhost:3000/1",
		"redrelay://tok@127.0.0.1:3000/1",
		"http://tok@localhost:3000/1",
	} {
		cfg, err := ParseURI(uri)
		if err != nil {
			t.Errorf("%s: %v", uri, err)
			continue
		}
		if !strings.HasPrefix(cfg.BaseURL, "http://") {
			t.Errorf("%s: base = %q, want http for localhost", uri, cfg.BaseURL)
		}
	}
}

func TestParseURIRemoteHTTPRefused(t *testing.T) {
	if _, err := ParseURI("http://tok@hub.example.com/0"); err == nil {
		t.Fatal("remote http:// must be refused without insecure=1")
	}
	cfg, err := ParseURI("http://tok@hub.example.com/0?insecure=1")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BaseURL != "http://hub.example.com" || !cfg.Insecure {
		t.Errorf("cfg = %+v", cfg)
	}
	cfg, err = ParseURI("redrelay://tok@hub.example.com/0?insecure=1")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BaseURL != "http://hub.example.com" {
		t.Errorf("base = %q, want http with insecure=1", cfg.BaseURL)
	}
}

func TestParseURIDBBounds(t *testing.T) {
	for _, db := range []string{"0", "31"} {
		if _, err := ParseURI("redrelay://tok@hub.example.com/" + db); err != nil {
			t.Errorf("db %s should be valid: %v", db, err)
		}
	}
	for _, uri := range []string{
		"redrelay://tok@hub.example.com/32",
		"redrelay://tok@hub.example.com/-1",
		"redrelay://tok@hub.example.com/abc",
		"redrelay://tok@hub.example.com/1/extra",
	} {
		if _, err := ParseURI(uri); !errors.Is(err, ErrInvalidURI) {
			t.Errorf("%s: err = %v, want ErrInvalidURI", uri, err)
		}
	}
}

func TestParseURIValidation(t *testing.T) {
	for _, uri := range []string{
		"",
		"redrelay://hub.example.com/0",  // missing token
		"redis://tok@hub.example.com/0", // wrong scheme
		"redrelay://tok@hub.example.com/0?consistency=x",  // bad consistency
		"redrelay://tok@hub.example.com/0?insecure=maybe", // bad insecure
		"redrelay://tok@hub.example.com/0?timeout_ms=-5",  // bad timeout
	} {
		if _, err := ParseURI(uri); !errors.Is(err, ErrInvalidURI) {
			t.Errorf("%q: err = %v, want ErrInvalidURI", uri, err)
		}
	}
	cfg, err := ParseURI("redrelay://tok@hub.example.com/0?timeout_ms=1500")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Timeout != 1500*time.Millisecond {
		t.Errorf("timeout = %v", cfg.Timeout)
	}
}

func TestMaskURI(t *testing.T) {
	masked := MaskURI("redrelay://super-secret@hub.example.com/2?app=myapp")
	if strings.Contains(masked, "super-secret") {
		t.Fatalf("masked URI leaks token: %s", masked)
	}
	if !strings.Contains(masked, "***@hub.example.com/2") {
		t.Errorf("masked = %s", masked)
	}
	if got := MaskURI("not a uri with secret"); strings.Contains(got, "secret") {
		t.Errorf("invalid URI echoed back: %s", got)
	}
}

func TestNewFromEnv(t *testing.T) {
	t.Setenv(EnvURI, "redrelay://env-token@hub.example.com/3")
	c, err := NewFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if c.Config().DB != 3 {
		t.Errorf("db = %d", c.Config().DB)
	}
	c2, err := New("")
	if err != nil {
		t.Fatal(err)
	}
	if c2.Config().Token != "env-token" {
		t.Error("New(\"\") should fall back to REDRELAY_URI")
	}
}

// fakeHub records one request and replies with a canned envelope.
type fakeHub struct {
	server  *httptest.Server
	hits    atomic.Int32
	lastURL string
	header  http.Header
	body    []byte
	reply   string
	status  int
}

func newFakeHub(t *testing.T, reply string) *fakeHub {
	t.Helper()
	f := &fakeHub{reply: reply, status: http.StatusOK}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hits.Add(1)
		f.lastURL = r.URL.Path
		f.header = r.Header.Clone()
		f.body, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(f.status)
		io.WriteString(w, f.reply)
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeHub) client(t *testing.T, query string) *Client {
	t.Helper()
	host := strings.TrimPrefix(f.server.URL, "http://")
	c, err := New("redrelay://test-token@" + host + "/2" + query)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestCmdWireFormat(t *testing.T) {
	hub := newFakeHub(t, `{"ok":true,"result":"OK"}`)
	c := hub.client(t, "?node=node-9&app=wiretest&consistency=fast")
	res, err := c.Cmd(context.Background(), "set", "k", "v")
	if err != nil {
		t.Fatal(err)
	}
	if res != "OK" {
		t.Errorf("res = %v", res)
	}
	if hub.lastURL != "/v1/node-9/db/2" {
		t.Errorf("path = %s", hub.lastURL)
	}
	var sent []any
	if err := json.Unmarshal(hub.body, &sent); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 3 || sent[0] != "SET" || sent[1] != "k" || sent[2] != "v" {
		t.Errorf("body = %s", hub.body)
	}
	checks := map[string]string{
		"Authorization":          "Bearer test-token",
		"Content-Type":           "application/json",
		"User-Agent":             "redrelay-go/0.1.0-beta",
		"X-App-Name":             "wiretest",
		"X-Redrelay-Consistency": "fast",
	}
	for name, want := range checks {
		if got := hub.header.Get(name); got != want {
			t.Errorf("header %s = %q, want %q", name, got, want)
		}
	}
	if hub.header.Get("X-Timeout-Ms") == "" {
		t.Error("X-Timeout-Ms header missing")
	}
	if hub.hits.Load() != 1 {
		t.Errorf("hits = %d, want exactly 1 (no retries)", hub.hits.Load())
	}
}

func TestCmdNoNodeEndpointAndSetOptions(t *testing.T) {
	hub := newFakeHub(t, `{"ok":true,"result":"OK"}`)
	c := hub.client(t, "")
	if _, err := c.Set(context.Background(), "k", "v", WithEX(60), WithNX()); err != nil {
		t.Fatal(err)
	}
	if hub.lastURL != "/db/2" {
		t.Errorf("path = %s", hub.lastURL)
	}
	if got := string(hub.body); got != `["SET","k","v","EX",60,"NX"]` {
		t.Errorf("body = %s", got)
	}
	if _, err := c.Set(context.Background(), "k", "v", WithEX(1), WithPX(1)); err == nil {
		t.Error("EX+PX together must fail before sending")
	}
	if hub.hits.Load() != 1 {
		t.Errorf("hits = %d, invalid SET must not be sent", hub.hits.Load())
	}
}

func TestPipelineAndMulti(t *testing.T) {
	hub := newFakeHub(t, `{"ok":true,"results":["OK",1]}`)
	c := hub.client(t, "")
	res, err := c.Pipeline(context.Background(), [][]any{{"SET", "k", "v"}, {"INCR", "n"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(res) != 2 || res[0] != "OK" || res[1] != int64(1) {
		t.Errorf("res = %#v", res)
	}
	if hub.lastURL != "/db/2/pipeline" {
		t.Errorf("path = %s", hub.lastURL)
	}
	if got := hub.header.Get("X-Redis-Atomic"); got != "false" {
		t.Errorf("X-Redis-Atomic = %q, want false", got)
	}
	if _, err := c.Multi(context.Background(), [][]any{{"PING"}}); err != nil {
		t.Fatal(err)
	}
	if got := hub.header.Get("X-Redis-Atomic"); got != "true" {
		t.Errorf("X-Redis-Atomic = %q, want true", got)
	}
}

func TestTypedErrorAndNoRetry(t *testing.T) {
	hub := newFakeHub(t, `{"ok":false,"error":"bad command","code":"ERR_BAD"}`)
	hub.status = http.StatusBadRequest
	c := hub.client(t, "")
	_, err := c.Cmd(context.Background(), "NOPE")
	var hubErr *Error
	if !errors.As(err, &hubErr) {
		t.Fatalf("err = %v, want *Error", err)
	}
	if hubErr.StatusCode != 400 || hubErr.Code != "ERR_BAD" {
		t.Errorf("hubErr = %+v", hubErr)
	}
	if hub.hits.Load() != 1 {
		t.Errorf("hits = %d, a sent command must never be retried", hub.hits.Load())
	}
}

func TestHGetAllFlatArray(t *testing.T) {
	hub := newFakeHub(t, `{"ok":true,"result":["name","jack","visits",3]}`)
	c := hub.client(t, "")
	m, err := c.HGetAll(context.Background(), "user:1")
	if err != nil {
		t.Fatal(err)
	}
	if m["name"] != "jack" || m["visits"] != int64(3) {
		t.Errorf("m = %#v", m)
	}
}

func TestIdempotencyKeyHeader(t *testing.T) {
	hub := newFakeHub(t, `{"ok":true,"result":1}`)
	c := hub.client(t, "")
	if _, err := c.CmdWithIdempotencyKey(context.Background(), "op-123", "INCR", "n"); err != nil {
		t.Fatal(err)
	}
	if got := hub.header.Get("X-Idempotency-Key"); got != "op-123" {
		t.Errorf("X-Idempotency-Key = %q", got)
	}
}
