package redrelay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// EnvURI is the environment variable read by NewFromEnv and by New("").
const EnvURI = "REDRELAY_URI"

// maxResponseBytes caps a hub response body so a broken hub cannot
// exhaust memory. Command results larger than this need Cmd on a
// narrower key range.
const maxResponseBytes = 32 << 20

// Error is a hub-side failure: HTTP status >= 400, or a 200 body with
// ok:false. Use errors.As to inspect StatusCode and Code.
type Error struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *Error) Error() string {
	switch {
	case e.Code != "" && e.Message != "":
		return fmt.Sprintf("redrelay: %s (code=%s, http=%d)", e.Message, e.Code, e.StatusCode)
	case e.Message != "":
		return fmt.Sprintf("redrelay: %s (http=%d)", e.Message, e.StatusCode)
	case e.Code != "":
		return fmt.Sprintf("redrelay: error code=%s (http=%d)", e.Code, e.StatusCode)
	default:
		return fmt.Sprintf("redrelay: hub error (http=%d)", e.StatusCode)
	}
}

// Client is a RedRelay client. It is safe for concurrent use; each call
// is a single HTTP POST and is never retried automatically, because a
// sent command may already have been applied by the hub.
type Client struct {
	mu                  sync.Mutex
	cfg                 *Config
	httpClient          *http.Client
	timeout             time.Duration
	app                 string
	consistency         string
	idempotencyKey      string
	bootstrapHubURLs    []string
	hubIndex            int
	retryOnRateLimit    bool
	maxRateLimitRetries int
	rateLimitBaseMs     int
	rateLimitMaxMs      int
	relayPolicy         string
	region              string
	country             string
	continent           string
	silent              bool
	meshClient          *MeshClient
	activeTransportTier string
}

// Option customises a Client at construction time.
type Option func(*Client)

// WithTimeout sets the per-request timeout. Zero or negative disables
// the client-side timeout (the caller's context still applies) and no
// X-Timeout-Ms header is sent unless the context has a deadline.
func WithTimeout(d time.Duration) Option {
	return func(c *Client) { c.timeout = d }
}

// WithHTTPClient supplies a custom *http.Client (proxies, TLS config,
// test transports). The client is never closed by Close.
func WithHTTPClient(h *http.Client) Option {
	return func(c *Client) {
		if h != nil {
			c.httpClient = h
		}
	}
}

// WithAppName overrides the X-App-Name header (URI app= wins otherwise).
func WithAppName(name string) Option {
	return func(c *Client) {
		if strings.TrimSpace(name) != "" {
			c.app = name
		}
	}
}

// WithConsistency overrides consistency ("strong" or "fast"). Invalid
// values are ignored; validate with ParseURI if unsure.
func WithConsistency(v string) Option {
	return func(c *Client) {
		v = strings.ToLower(strings.TrimSpace(v))
		if v == "strong" || v == "fast" {
			c.consistency = v
		}
	}
}

// WithIdempotencyKey sends X-Idempotency-Key on every request. Prefer
// CmdWithIdempotencyKey / PipelineWithIdempotencyKey with a fresh key
// per logical operation; a fixed client-wide key can make distinct
// commands look like replays of one another.
func WithIdempotencyKey(key string) Option {
	return func(c *Client) { c.idempotencyKey = key }
}

// WithBootstrapHubURLs adds backup Main Hub URLs rotated on network failure or mesh route fallback.
func WithBootstrapHubURLs(urls ...string) Option {
	return func(c *Client) {
		seen := map[string]bool{}
		out := make([]string, 0, 1+len(urls))
		add := func(u string) {
			clean := strings.TrimRight(strings.TrimSpace(u), "/")
			if clean != "" && !seen[clean] {
				seen[clean] = true
				out = append(out, clean)
			}
		}
		if c.cfg != nil {
			add(c.cfg.BaseURL)
		}
		for _, u := range urls {
			add(u)
		}
		if len(out) > 0 {
			c.bootstrapHubURLs = out
		}
	}
}

// WithRetryOnRateLimit controls jittered backoff for pre-execution HTTP 429 rate-limit responses (default true).
func WithRetryOnRateLimit(enabled bool) Option {
	return func(c *Client) { c.retryOnRateLimit = enabled }
}

// WithMaxRateLimitRetries sets max retries for HTTP 429 rate-limit responses (default 3).
func WithMaxRateLimitRetries(n int) Option {
	return func(c *Client) {
		if n >= 0 && n <= 10 {
			c.maxRateLimitRetries = n
		}
	}
}

// WithRateLimitBackoff configures base and max jittered backoff bounds in milliseconds.
func WithRateLimitBackoff(baseMs, maxMs int) Option {
	return func(c *Client) {
		if baseMs > 0 {
			c.rateLimitBaseMs = baseMs
		}
		if maxMs > 0 {
			c.rateLimitMaxMs = maxMs
		}
	}
}

// WithRelayPolicy sets the per-client mesh relay policy ("auto", "official_only", or "strict_two_hop").
func WithRelayPolicy(policy string) Option {
	return func(c *Client) {
		if policy == "auto" || policy == "official_only" || policy == "strict_two_hop" {
			c.relayPolicy = policy
		}
	}
}

// WithRegion configures geo-routing hints for ConnectMesh().
func WithRegion(region, country, continent string) Option {
	return func(c *Client) {
		c.region = region
		c.country = country
		c.continent = continent
	}
}

// WithSilent disables the one-line "[RedRelay] Transport: <TIER>" log on ConnectMesh().
func WithSilent(silent bool) Option {
	return func(c *Client) { c.silent = silent }
}

// New builds a Client from a redrelay:// URI. An empty URI falls back
// to the REDRELAY_URI environment variable.
func New(uri string, opts ...Option) (*Client, error) {
	if strings.TrimSpace(uri) == "" {
		uri = os.Getenv(EnvURI)
	}
	cfg, err := ParseURI(uri)
	if err != nil {
		return nil, err
	}
	return NewWithConfig(cfg, opts...)
}

// NewFromEnv builds a Client from REDRELAY_URI.
func NewFromEnv(opts ...Option) (*Client, error) {
	return New("", opts...)
}

// NewWithConfig builds a Client from an already-parsed Config.
func NewWithConfig(cfg *Config, opts ...Option) (*Client, error) {
	if cfg == nil {
		return nil, fmt.Errorf("%w: nil config", ErrInvalidURI)
	}
	if cfg.Token == "" {
		return nil, fmt.Errorf("%w: missing token", ErrInvalidURI)
	}
	if cfg.DB < 0 || cfg.DB > 31 {
		return nil, fmt.Errorf("%w: db must be between 0 and 31, got %d", ErrInvalidURI, cfg.DB)
	}
	base := strings.TrimRight(cfg.BaseURL, "/")
	if base == "" {
		base = DefaultHub
	}
	consistency := strings.ToLower(cfg.Consistency)
	if consistency != "fast" {
		consistency = "strong"
	}
	app := cfg.App
	if app == "" {
		app = DefaultAppName
	}
	timeout := cfg.Timeout
	if timeout == 0 {
		timeout = DefaultTimeout
	}
	copied := *cfg
	copied.BaseURL = base
	c := &Client{
		cfg:                 &copied,
		httpClient:          http.DefaultClient,
		timeout:             timeout,
		app:                 app,
		consistency:         consistency,
		bootstrapHubURLs:    []string{base},
		retryOnRateLimit:    true,
		maxRateLimitRetries: 3,
		rateLimitBaseMs:     75,
		rateLimitMaxMs:      2000,
		relayPolicy:         "auto",
		activeTransportTier: "TIER4_HUB_HTTPS",
	}
	for _, opt := range opts {
		if opt != nil {
			opt(c)
		}
	}
	return c, nil
}

// ActiveTransportTier returns the active transport tier string.
func (c *Client) ActiveTransportTier() string {
	c.mu.Lock()
	mc := c.meshClient
	tier := c.activeTransportTier
	c.mu.Unlock()
	if mc != nil {
		return mc.ActiveTransportTier()
	}
	return tier
}

// Mesh returns the active MeshClient if ConnectMesh has been called.
func (c *Client) Mesh() *MeshClient {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.meshClient
}

// ConnectMesh negotiates a 4-tier Zero-Trust RRM1 tunnel via /api/mesh/route.
func (c *Client) ConnectMesh(ctx context.Context, rttProbes ...RTTProbe) (*MeshClient, error) {
	c.mu.Lock()
	old := c.meshClient
	mc, err := NewMeshClient(MeshConfig{
		BaseURL:          c.currentBaseURLLocked(),
		BootstrapHubURLs: c.bootstrapHubURLs,
		Token:            c.cfg.Token,
		NodeID:           c.cfg.NodeID,
		DB:               c.cfg.DB,
		RelayPolicy:      c.relayPolicy,
		Region:           c.region,
		Country:          c.country,
		Continent:        c.continent,
		Silent:           c.silent,
		HTTPClient:       c.httpClient,
	})
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if old != nil {
		_ = old.Close()
	}
	plan, err := mc.RequestRoutePlan(ctx, rttProbes)
	if err != nil {
		_ = mc.Close()
		return nil, err
	}
	if _, err := mc.ConnectWithPlan(ctx, plan); err != nil {
		_ = mc.Close()
		return nil, err
	}
	c.mu.Lock()
	c.meshClient = mc
	c.activeTransportTier = mc.ActiveTransportTier()
	c.mu.Unlock()
	return mc, nil
}

func (c *Client) currentBaseURLLocked() string {
	if len(c.bootstrapHubURLs) == 0 {
		return c.cfg.BaseURL
	}
	return c.bootstrapHubURLs[c.hubIndex%len(c.bootstrapHubURLs)]
}

func (c *Client) rotateHubURL() {
	c.mu.Lock()
	if len(c.bootstrapHubURLs) > 1 {
		c.hubIndex = (c.hubIndex + 1) % len(c.bootstrapHubURLs)
	}
	c.mu.Unlock()
}

// Config returns a copy of the client's parsed configuration. The copy
// contains the token; do not log it. Use MaskURI for display.
func (c *Client) Config() Config { return *c.cfg }

// Close is a no-op: the client holds no connection of its own (the
// underlying http.Client is shared and left alone). It exists so call
// sites can defer Close like other Redis clients.
func (c *Client) Close() error {
	c.mu.Lock()
	mc := c.meshClient
	c.meshClient = nil
	c.mu.Unlock()
	if mc != nil {
		return mc.Close()
	}
	return nil
}

// CloseContext is Close with a context check, for call sites that
// propagate cancellation uniformly.
func (c *Client) CloseContext(ctx context.Context) error {
	if ctx == nil {
		return errors.New("redrelay: nil context")
	}
	return ctx.Err()
}

// endpoint builds {base}/db/{db} or {base}/v1/{node}/db/{db},
// optionally with the /pipeline suffix.
func (c *Client) endpoint(pipeline bool) string {
	c.mu.Lock()
	base := c.currentBaseURLLocked()
	c.mu.Unlock()
	var b strings.Builder
	b.WriteString(base)
	if c.cfg.NodeID != "" {
		b.WriteString("/v1/")
		b.WriteString(url.PathEscape(c.cfg.NodeID))
	}
	b.WriteString("/db/")
	b.WriteString(strconv.Itoa(c.cfg.DB))
	if pipeline {
		b.WriteString("/pipeline")
	}
	return b.String()
}

// Cmd runs one command, e.g. Cmd(ctx, "SET", "k", "v"). The command
// name is upper-cased; args must be string, []byte, bool, numeric or
// nil. The result mirrors the hub JSON: int64 for integers, float64
// for other numbers, string, bool, []any, map[string]any, or nil.
//
// A transport failure is returned as-is and never retried: the command
// may already have been applied, so blindly resending could double it.
func (c *Client) Cmd(ctx context.Context, args ...any) (any, error) {
	return c.cmd(ctx, c.idempotencyKey, args)
}

// CmdWithIdempotencyKey is Cmd with a per-call X-Idempotency-Key.
func (c *Client) CmdWithIdempotencyKey(ctx context.Context, key string, args ...any) (any, error) {
	return c.cmd(ctx, key, args)
}

func (c *Client) cmd(ctx context.Context, idempotencyKey string, args []any) (any, error) {
	cmd, err := normalizeCommand(args)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	mc := c.meshClient
	c.mu.Unlock()
	if mc != nil && mc.IsActive() && idempotencyKey == "" {
		if env, mErr := mc.SendCommand(ctx, cmd); mErr == nil {
			if raw, ok := env["result"]; ok {
				return convertValue(raw), nil
			}
			return nil, nil
		}
	}
	body, err := json.Marshal(cmd)
	if err != nil {
		return nil, fmt.Errorf("redrelay: encode command: %w", err)
	}
	env, err := c.postWithRateLimitBackoff(ctx, false, body, idempotencyKey, nil)
	if err != nil {
		return nil, err
	}
	if raw, ok := env["result"]; ok {
		return convertValue(raw), nil
	}
	return nil, nil
}

// Pipeline runs commands in one POST to .../pipeline with
// X-Redis-Atomic: false. Results come back in command order; a
// per-command failure is returned in place as a map with "error"/"code"
// keys, matching the hub, rather than failing the whole batch.
func (c *Client) Pipeline(ctx context.Context, cmds [][]any) ([]any, error) {
	return c.pipeline(ctx, cmds, false, c.idempotencyKey)
}

// Multi is Pipeline with X-Redis-Atomic: true (MULTI/EXEC semantics
// on the hub side).
func (c *Client) Multi(ctx context.Context, cmds [][]any) ([]any, error) {
	return c.pipeline(ctx, cmds, true, c.idempotencyKey)
}

// PipelineWithIdempotencyKey is Pipeline/Multi with a per-call
// X-Idempotency-Key; atomic selects the X-Redis-Atomic header.
func (c *Client) PipelineWithIdempotencyKey(ctx context.Context, cmds [][]any, atomic bool, key string) ([]any, error) {
	return c.pipeline(ctx, cmds, atomic, key)
}

func (c *Client) pipeline(ctx context.Context, cmds [][]any, atomic bool, idempotencyKey string) ([]any, error) {
	if len(cmds) == 0 {
		return nil, errors.New("redrelay: pipeline needs at least one command")
	}
	normalized := make([][]any, len(cmds))
	for i, args := range cmds {
		cmd, err := normalizeCommand(args)
		if err != nil {
			return nil, fmt.Errorf("redrelay: pipeline command %d: %w", i, err)
		}
		normalized[i] = cmd
	}
	c.mu.Lock()
	mc := c.meshClient
	c.mu.Unlock()
	if mc != nil && mc.IsActive() && idempotencyKey == "" && !atomic && len(normalized) <= MaxMeshPipelineCmds {
		if env, mErr := mc.SendPipeline(ctx, normalized, false); mErr == nil {
			if raw, ok := env["results"]; ok {
				if list, ok := convertValue(raw).([]any); ok {
					return list, nil
				}
			}
		}
	}
	body, err := json.Marshal(normalized)
	if err != nil {
		return nil, fmt.Errorf("redrelay: encode pipeline: %w", err)
	}
	extra := map[string]string{"X-Redis-Atomic": strconv.FormatBool(atomic)}
	env, err := c.postWithRateLimitBackoff(ctx, true, body, idempotencyKey, extra)
	if err != nil {
		return nil, err
	}
	if raw, ok := env["results"]; ok {
		if list, ok := convertValue(raw).([]any); ok {
			return list, nil
		}
		return nil, fmt.Errorf("redrelay: hub returned non-array pipeline results")
	}
	if raw, ok := env["result"]; ok {
		if list, ok := convertValue(raw).([]any); ok {
			return list, nil
		}
	}
	return nil, fmt.Errorf("redrelay: hub response missing results")
}

func (c *Client) postWithRateLimitBackoff(ctx context.Context, isPipeline bool, body []byte, idempotencyKey string, extra map[string]string) (map[string]any, error) {
	maxRetries := 0
	if c.retryOnRateLimit {
		maxRetries = c.maxRateLimitRetries
	}
	attempt := 0
	for {
		env, err := c.post(ctx, c.endpoint(isPipeline), body, idempotencyKey, extra)
		if err == nil {
			return env, nil
		}
		if !isTokenRateLimit429(err) || attempt >= maxRetries {
			return nil, err
		}
		delayMs := computeRateLimitJitterMs(attempt, c.rateLimitBaseMs, c.rateLimitMaxMs)
		attempt++
		timer := time.NewTimer(time.Duration(delayMs) * time.Millisecond)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		}
	}
}

// post performs exactly one HTTP request. Only pre-execution 429 rate-limit responses may be retried above.
func (c *Client) post(ctx context.Context, endpoint string, body []byte, idempotencyKey string, extra map[string]string) (map[string]any, error) {
	if ctx == nil {
		return nil, errors.New("redrelay: nil context")
	}
	reqCtx := ctx
	cancel := context.CancelFunc(nil)
	if c.timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, c.timeout)
		defer cancel()
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("redrelay: build request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+c.cfg.Token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("X-App-Name", c.app)
	req.Header.Set("X-RedRelay-Consistency", c.consistency)
	if ms := effectiveTimeoutMs(reqCtx, c.timeout); ms > 0 {
		req.Header.Set("X-Timeout-Ms", strconv.FormatInt(ms, 10))
	}
	if idempotencyKey != "" {
		req.Header.Set("X-Idempotency-Key", idempotencyKey)
	}
	for k, v := range extra {
		req.Header.Set(k, v)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		c.rotateHubURL()
		// The command may already have reached the hub; report the
		// unknown outcome instead of resending it.
		return nil, fmt.Errorf("redrelay: request failed, outcome unknown, not retried: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("redrelay: read response, outcome unknown, not retried: %w", err)
	}
	if len(raw) > maxResponseBytes {
		return nil, fmt.Errorf("redrelay: hub response exceeds %d bytes", maxResponseBytes)
	}

	var env map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&env); err != nil {
		if resp.StatusCode >= 400 {
			return nil, &Error{StatusCode: resp.StatusCode, Message: strings.TrimSpace(string(raw))}
		}
		return nil, fmt.Errorf("redrelay: decode hub response (http=%d): %w", resp.StatusCode, err)
	}

	okVal, hasOK := env["ok"].(bool)
	if resp.StatusCode >= 400 || (hasOK && !okVal) {
		return nil, &Error{
			StatusCode: resp.StatusCode,
			Code:       stringField(env, "code"),
			Message:    firstStringField(env, "error", "message"),
		}
	}
	return env, nil
}

// effectiveTimeoutMs is the sooner of the client timeout and any
// context deadline, in whole milliseconds (at least 1 when set).
func effectiveTimeoutMs(ctx context.Context, clientTimeout time.Duration) int64 {
	best := clientTimeout
	if deadline, ok := ctx.Deadline(); ok {
		if remaining := time.Until(deadline); best <= 0 || remaining < best {
			best = remaining
		}
	}
	if best <= 0 {
		return 0
	}
	ms := best.Milliseconds()
	if ms < 1 {
		ms = 1
	}
	return ms
}

func stringField(env map[string]any, key string) string {
	if s, ok := env[key].(string); ok {
		return s
	}
	return ""
}

func firstStringField(env map[string]any, keys ...string) string {
	for _, k := range keys {
		if s := stringField(env, k); s != "" {
			return s
		}
	}
	return ""
}

// normalizeCommand validates args and upper-cases the command name.
func normalizeCommand(args []any) ([]any, error) {
	if len(args) == 0 {
		return nil, errors.New("redrelay: empty command")
	}
	name, ok := args[0].(string)
	if !ok || strings.TrimSpace(name) == "" {
		return nil, fmt.Errorf("redrelay: command name must be a non-empty string, got %T", args[0])
	}
	out := make([]any, len(args))
	out[0] = strings.ToUpper(strings.TrimSpace(name))
	for i, arg := range args[1:] {
		v, err := normalizeArg(arg)
		if err != nil {
			return nil, fmt.Errorf("redrelay: argument %d: %w", i+1, err)
		}
		out[i+1] = v
	}
	return out, nil
}

func normalizeArg(arg any) (any, error) {
	switch v := arg.(type) {
	case nil, string, bool,
		int, int8, int16, int32, int64,
		uint, uint8, uint16, uint32, uint64,
		json.Number:
		return v, nil
	case []byte:
		return string(v), nil
	case float32:
		return normalizeFloat(float64(v))
	case float64:
		return normalizeFloat(v)
	default:
		return nil, fmt.Errorf("unsupported type %T (want string, []byte, bool, numeric or nil)", arg)
	}
}

func normalizeFloat(f float64) (any, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil, fmt.Errorf("non-finite number %v cannot be sent as JSON", f)
	}
	return f, nil
}

// convertValue turns json.Number leaves into int64/float64 recursively.
func convertValue(v any) any {
	switch t := v.(type) {
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return i
		}
		if f, err := t.Float64(); err == nil {
			return f
		}
		return t.String()
	case []any:
		for i := range t {
			t[i] = convertValue(t[i])
		}
		return t
	case map[string]any:
		for k := range t {
			t[k] = convertValue(t[k])
		}
		return t
	default:
		return v
	}
}

func toInt64(v any) (int64, error) {
	switch t := v.(type) {
	case int64:
		return t, nil
	case float64:
		return int64(t), nil
	case bool:
		if t {
			return 1, nil
		}
		return 0, nil
	case string:
		return strconv.ParseInt(strings.TrimSpace(t), 10, 64)
	case nil:
		return 0, errors.New("redrelay: hub returned nil where a number was expected")
	default:
		return 0, fmt.Errorf("redrelay: hub returned %T where a number was expected", v)
	}
}

func toBool(v any) (bool, error) {
	switch t := v.(type) {
	case bool:
		return t, nil
	case int64:
		return t != 0, nil
	case float64:
		return t != 0, nil
	case string:
		switch strings.ToUpper(strings.TrimSpace(t)) {
		case "OK", "1", "TRUE":
			return true, nil
		case "0", "FALSE", "":
			return false, nil
		}
	}
	return false, fmt.Errorf("redrelay: hub returned %v (%T) where a boolean was expected", v, v)
}

func toSlice(v any) ([]any, error) {
	if v == nil {
		return nil, nil
	}
	if list, ok := v.([]any); ok {
		return list, nil
	}
	return nil, fmt.Errorf("redrelay: hub returned %T where an array was expected", v)
}

func requireKey(key string) error {
	if key == "" {
		return errors.New("redrelay: empty key")
	}
	return nil
}

// --- Command helpers (mirroring redrelay-py) ---

// Ping runs PING and returns the hub reply, normally "PONG".
func (c *Client) Ping(ctx context.Context) (string, error) {
	res, err := c.Cmd(ctx, "PING")
	if err != nil {
		return "", err
	}
	if s, ok := res.(string); ok {
		return s, nil
	}
	return fmt.Sprintf("%v", res), nil
}

// Get returns the value at key, or nil when the key does not exist.
func (c *Client) Get(ctx context.Context, key string) (any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	return c.Cmd(ctx, "GET", key)
}

// SetOption adds a SET modifier: WithEX, WithPX, WithNX, WithXX.
type SetOption func(*setOptions)

type setOptions struct {
	exSeconds int64
	pxMillis  int64
	nx        bool
	xx        bool
}

// WithEX sets an expiry in seconds (SET ... EX n).
func WithEX(seconds int64) SetOption { return func(o *setOptions) { o.exSeconds = seconds } }

// WithPX sets an expiry in milliseconds (SET ... PX n).
func WithPX(millis int64) SetOption { return func(o *setOptions) { o.pxMillis = millis } }

// WithNX only sets the key if it does not already exist.
func WithNX() SetOption { return func(o *setOptions) { o.nx = true } }

// WithXX only sets the key if it already exists.
func WithXX() SetOption { return func(o *setOptions) { o.xx = true } }

// Set sets key to value. The result is "OK", or nil when NX/XX
// prevented the write.
func (c *Client) Set(ctx context.Context, key string, value any, opts ...SetOption) (any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	var o setOptions
	for _, opt := range opts {
		if opt != nil {
			opt(&o)
		}
	}
	if o.exSeconds < 0 || o.pxMillis < 0 {
		return nil, errors.New("redrelay: SET expiry must be positive")
	}
	if o.exSeconds > 0 && o.pxMillis > 0 {
		return nil, errors.New("redrelay: SET takes EX or PX, not both")
	}
	if o.nx && o.xx {
		return nil, errors.New("redrelay: SET takes NX or XX, not both")
	}
	args := []any{"SET", key, value}
	if o.exSeconds > 0 {
		args = append(args, "EX", o.exSeconds)
	}
	if o.pxMillis > 0 {
		args = append(args, "PX", o.pxMillis)
	}
	if o.nx {
		args = append(args, "NX")
	}
	if o.xx {
		args = append(args, "XX")
	}
	return c.Cmd(ctx, args...)
}

// Del deletes keys and returns how many were removed.
func (c *Client) Del(ctx context.Context, keys ...string) (int64, error) {
	if len(keys) == 0 {
		return 0, errors.New("redrelay: DEL needs at least one key")
	}
	args := make([]any, 0, len(keys)+1)
	args = append(args, "DEL")
	for _, k := range keys {
		if err := requireKey(k); err != nil {
			return 0, err
		}
		args = append(args, k)
	}
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// Exists returns how many of the keys exist.
func (c *Client) Exists(ctx context.Context, keys ...string) (int64, error) {
	if len(keys) == 0 {
		return 0, errors.New("redrelay: EXISTS needs at least one key")
	}
	args := make([]any, 0, len(keys)+1)
	args = append(args, "EXISTS")
	for _, k := range keys {
		if err := requireKey(k); err != nil {
			return 0, err
		}
		args = append(args, k)
	}
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// Expire sets a key's lifetime in seconds; false means no such key.
func (c *Client) Expire(ctx context.Context, key string, seconds int64) (bool, error) {
	if err := requireKey(key); err != nil {
		return false, err
	}
	res, err := c.Cmd(ctx, "EXPIRE", key, seconds)
	if err != nil {
		return false, err
	}
	return toBool(res)
}

// TTL returns seconds left on a key (-1 no expiry, -2 no key).
func (c *Client) TTL(ctx context.Context, key string) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	res, err := c.Cmd(ctx, "TTL", key)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// Incr increments an integer key by 1 and returns the new value.
func (c *Client) Incr(ctx context.Context, key string) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	res, err := c.Cmd(ctx, "INCR", key)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// IncrBy increments an integer key by delta and returns the new value.
func (c *Client) IncrBy(ctx context.Context, key string, delta int64) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	res, err := c.Cmd(ctx, "INCRBY", key, delta)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// Decr decrements an integer key by 1 and returns the new value.
func (c *Client) Decr(ctx context.Context, key string) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	res, err := c.Cmd(ctx, "DECR", key)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// DecrBy decrements an integer key by delta and returns the new value.
func (c *Client) DecrBy(ctx context.Context, key string, delta int64) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	res, err := c.Cmd(ctx, "DECRBY", key, delta)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// MGet returns values for keys in order; missing keys are nil.
func (c *Client) MGet(ctx context.Context, keys ...string) ([]any, error) {
	if len(keys) == 0 {
		return nil, errors.New("redrelay: MGET needs at least one key")
	}
	args := make([]any, 0, len(keys)+1)
	args = append(args, "MGET")
	for _, k := range keys {
		if err := requireKey(k); err != nil {
			return nil, err
		}
		args = append(args, k)
	}
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return nil, err
	}
	return toSlice(res)
}

// MSet sets many keys at once. Keys are sent in sorted order so the
// wire form is deterministic.
func (c *Client) MSet(ctx context.Context, pairs map[string]any) (any, error) {
	if len(pairs) == 0 {
		return nil, errors.New("redrelay: MSET needs at least one pair")
	}
	keys := make([]string, 0, len(pairs))
	for k := range pairs {
		if err := requireKey(k); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	args := make([]any, 0, 1+2*len(keys))
	args = append(args, "MSET")
	for _, k := range keys {
		args = append(args, k, pairs[k])
	}
	return c.Cmd(ctx, args...)
}

// HSet sets one hash field and returns 1 if the field is new, else 0.
func (c *Client) HSet(ctx context.Context, key, field string, value any) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if field == "" {
		return 0, errors.New("redrelay: empty hash field")
	}
	res, err := c.Cmd(ctx, "HSET", key, field, value)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// HSetMap sets many hash fields at once (sorted, deterministic).
func (c *Client) HSetMap(ctx context.Context, key string, fields map[string]any) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if len(fields) == 0 {
		return 0, errors.New("redrelay: HSET needs at least one field")
	}
	names := make([]string, 0, len(fields))
	for f := range fields {
		if f == "" {
			return 0, errors.New("redrelay: empty hash field")
		}
		names = append(names, f)
	}
	sort.Strings(names)
	args := make([]any, 0, 2+2*len(names))
	args = append(args, "HSET", key)
	for _, f := range names {
		args = append(args, f, fields[f])
	}
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// HGet returns one hash field, or nil when missing.
func (c *Client) HGet(ctx context.Context, key, field string) (any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	if field == "" {
		return nil, errors.New("redrelay: empty hash field")
	}
	return c.Cmd(ctx, "HGET", key, field)
}

// HGetAll returns the whole hash. Both hub shapes are accepted: a JSON
// object, or Redis' flat [field, value, field, value] array.
func (c *Client) HGetAll(ctx context.Context, key string) (map[string]any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	res, err := c.Cmd(ctx, "HGETALL", key)
	if err != nil {
		return nil, err
	}
	switch t := res.(type) {
	case nil:
		return map[string]any{}, nil
	case map[string]any:
		return t, nil
	case []any:
		out := make(map[string]any, len(t)/2)
		for i := 0; i+1 < len(t); i += 2 {
			field, ok := t[i].(string)
			if !ok {
				field = fmt.Sprintf("%v", t[i])
			}
			out[field] = t[i+1]
		}
		return out, nil
	default:
		return nil, fmt.Errorf("redrelay: hub returned %T for HGETALL", res)
	}
}

// LPush prepends values to a list and returns the new length.
func (c *Client) LPush(ctx context.Context, key string, values ...any) (int64, error) {
	return c.push(ctx, "LPUSH", key, values)
}

// RPush appends values to a list and returns the new length.
func (c *Client) RPush(ctx context.Context, key string, values ...any) (int64, error) {
	return c.push(ctx, "RPUSH", key, values)
}

func (c *Client) push(ctx context.Context, cmd, key string, values []any) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if len(values) == 0 {
		return 0, fmt.Errorf("redrelay: %s needs at least one value", cmd)
	}
	args := make([]any, 0, len(values)+2)
	args = append(args, cmd, key)
	args = append(args, values...)
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// LRange returns list elements from start to stop (negative = from end).
func (c *Client) LRange(ctx context.Context, key string, start, stop int64) ([]any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	res, err := c.Cmd(ctx, "LRANGE", key, start, stop)
	if err != nil {
		return nil, err
	}
	return toSlice(res)
}

// SAdd adds members to a set and returns how many were new.
func (c *Client) SAdd(ctx context.Context, key string, members ...any) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if len(members) == 0 {
		return 0, errors.New("redrelay: SADD needs at least one member")
	}
	args := make([]any, 0, len(members)+2)
	args = append(args, "SADD", key)
	args = append(args, members...)
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// SMembers returns all members of a set.
func (c *Client) SMembers(ctx context.Context, key string) ([]any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	res, err := c.Cmd(ctx, "SMEMBERS", key)
	if err != nil {
		return nil, err
	}
	return toSlice(res)
}

// ZMember is one scored member for ZAddMembers.
type ZMember struct {
	Score  float64
	Member any
}

// ZAdd adds one scored member and returns 1 if it is new, else 0.
func (c *Client) ZAdd(ctx context.Context, key string, score float64, member any) (int64, error) {
	return c.ZAddMembers(ctx, key, ZMember{Score: score, Member: member})
}

// ZAddMembers adds scored members to a sorted set.
func (c *Client) ZAddMembers(ctx context.Context, key string, members ...ZMember) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if len(members) == 0 {
		return 0, errors.New("redrelay: ZADD needs at least one member")
	}
	args := make([]any, 0, 2+2*len(members))
	args = append(args, "ZADD", key)
	for _, m := range members {
		args = append(args, m.Score, m.Member)
	}
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// ZRange returns sorted-set members from start to stop by rank.
func (c *Client) ZRange(ctx context.Context, key string, start, stop int64) ([]any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	res, err := c.Cmd(ctx, "ZRANGE", key, start, stop)
	if err != nil {
		return nil, err
	}
	return toSlice(res)
}

// ZRangeWithScores is ZRange with WITHSCORES: a flat
// [member, score, member, score] array.
func (c *Client) ZRangeWithScores(ctx context.Context, key string, start, stop int64) ([]any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	res, err := c.Cmd(ctx, "ZRANGE", key, start, stop, "WITHSCORES")
	if err != nil {
		return nil, err
	}
	return toSlice(res)
}

// Publish sends a message to a channel and returns the receiver count.
func (c *Client) Publish(ctx context.Context, channel string, message any) (int64, error) {
	if channel == "" {
		return 0, errors.New("redrelay: empty channel")
	}
	res, err := c.Cmd(ctx, "PUBLISH", channel, message)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}
