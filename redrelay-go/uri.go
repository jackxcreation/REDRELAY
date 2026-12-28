// Package redrelay is a beta Go client for RedRelay.
//
// It speaks the same HTTP wire protocol as redrelay-py: one JSON command
// array per POST, Bearer-token auth, and no blind retries of a command
// that may already have been sent.
package redrelay

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// DefaultHub is used when a URI carries a token but no host.
const DefaultHub = "https://redrelay.onrender.com"

// DefaultAppName is sent as X-App-Name when the URI has no app parameter.
const DefaultAppName = "redrelay-go"

// Version is the Go SDK version matching the unified RedRelay monorepo release.
const Version = "3.4.0"

// UserAgent is sent on every request.
const UserAgent = "redrelay-go/" + Version

// DefaultTimeout bounds a single request when neither the URI nor an
// option sets a timeout. A shorter caller context deadline still wins.
const DefaultTimeout = 30 * time.Second

// ErrInvalidURI wraps every URI validation failure.
var ErrInvalidURI = errors.New("redrelay: invalid URI")

// Config is the parsed form of a redrelay:// URI.
type Config struct {
	// Token is the Bearer token from the URI userinfo.
	Token string
	// BaseURL is the hub base, e.g. https://redrelay.onrender.com.
	BaseURL string
	// Host is the hub host[:port] from the URI (empty means DefaultHub).
	Host string
	// DB is the logical database index, 0-31.
	DB int
	// NodeID, when set, routes to /v1/{node}/db/{db} instead of /db/{db}.
	NodeID string
	// App is sent as X-App-Name.
	App string
	// Consistency is "strong" (default) or "fast".
	Consistency string
	// Insecure records an explicit insecure=1 opt-in to plain HTTP.
	Insecure bool
	// Timeout is the per-request timeout; 0 means DefaultTimeout.
	Timeout time.Duration
}

// ParseURI parses a RedRelay URI:
//
//	redrelay://<token>@<host>/<db 0-31>?node=<nodeId>&app=<name>&consistency=strong|fast
//
// redrelays:// is the same with TLS forced. Plain http:// and https://
// URIs with the token in userinfo are also accepted. Remote hubs always
// use HTTPS; plain HTTP is used only for localhost, or for a remote hub
// when insecure=1 is given explicitly. An empty host means DefaultHub.
// An empty path means DB 0. An optional timeout_ms query parameter sets
// the per-request timeout in milliseconds.
func ParseURI(raw string) (*Config, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("%w: empty URI (set REDRELAY_URI or pass a URI)", ErrInvalidURI)
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidURI, err)
	}

	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "redrelay", "redrelays", "http", "https":
	default:
		return nil, fmt.Errorf("%w: unsupported scheme %q (want redrelay:// or redrelays://)", ErrInvalidURI, u.Scheme)
	}

	token := ""
	if u.User != nil {
		token = u.User.Username()
		if pw, ok := u.User.Password(); ok {
			if token == "" {
				token = pw
			} else {
				token = token + ":" + pw
			}
		}
	}
	if token == "" {
		return nil, fmt.Errorf("%w: missing token (want redrelay://<token>@<host>/<db>)", ErrInvalidURI)
	}

	q := u.Query()
	insecure := false
	if v := q.Get("insecure"); v != "" {
		switch strings.ToLower(v) {
		case "1", "true", "yes":
			insecure = true
		case "0", "false", "no":
		default:
			return nil, fmt.Errorf("%w: insecure must be 1 or 0, got %q", ErrInvalidURI, v)
		}
	}

	consistency := strings.ToLower(strings.TrimSpace(q.Get("consistency")))
	if consistency == "" {
		consistency = "strong"
	}
	if consistency != "strong" && consistency != "fast" {
		return nil, fmt.Errorf("%w: consistency must be strong or fast, got %q", ErrInvalidURI, consistency)
	}

	app := strings.TrimSpace(q.Get("app"))
	if app == "" {
		app = DefaultAppName
	}

	var timeout time.Duration
	if v := q.Get("timeout_ms"); v != "" {
		ms, err := strconv.Atoi(v)
		if err != nil || ms <= 0 {
			return nil, fmt.Errorf("%w: timeout_ms must be a positive integer, got %q", ErrInvalidURI, v)
		}
		timeout = time.Duration(ms) * time.Millisecond
	}

	db, err := parseDBPath(u.Path)
	if err != nil {
		return nil, err
	}

	host := u.Host
	base := ""
	if host == "" {
		base = DefaultHub
	} else {
		useTLS, err := resolveTLS(scheme, host, insecure)
		if err != nil {
			return nil, err
		}
		proto := "http"
		if useTLS {
			proto = "https"
		}
		base = proto + "://" + host
	}

	return &Config{
		Token:       token,
		BaseURL:     base,
		Host:        host,
		DB:          db,
		NodeID:      strings.TrimSpace(q.Get("node")),
		App:         app,
		Consistency: consistency,
		Insecure:    insecure,
		Timeout:     timeout,
	}, nil
}

// parseDBPath accepts "", "/", "/<db>" and "/db/<db>".
func parseDBPath(path string) (int, error) {
	p := strings.Trim(path, "/")
	if p == "" {
		return 0, nil
	}
	if rest, ok := strings.CutPrefix(p, "db/"); ok {
		p = rest
	}
	if strings.Contains(p, "/") {
		return 0, fmt.Errorf("%w: unexpected path %q (want /<db 0-31>)", ErrInvalidURI, path)
	}
	db, err := strconv.Atoi(p)
	if err != nil {
		return 0, fmt.Errorf("%w: db must be an integer 0-31, got %q", ErrInvalidURI, p)
	}
	if db < 0 || db > 31 {
		return 0, fmt.Errorf("%w: db must be between 0 and 31, got %d", ErrInvalidURI, db)
	}
	return db, nil
}

// resolveTLS decides HTTP vs HTTPS. Remote hubs require HTTPS; plain
// HTTP is allowed only for localhost or with an explicit insecure=1.
func resolveTLS(scheme, host string, insecure bool) (bool, error) {
	local := isLocalhost(host)
	switch scheme {
	case "redrelays", "https":
		return true, nil
	case "http":
		if local || insecure {
			return false, nil
		}
		return false, fmt.Errorf("%w: http:// to a remote hub is refused; use redrelay:// (HTTPS) or add insecure=1 to opt in", ErrInvalidURI)
	default: // redrelay
		if insecure {
			return false, nil
		}
		// Localhost hubs (e.g. a Termux node) speak plain HTTP;
		// every remote hub is upgraded to HTTPS.
		return !local, nil
	}
}

func isLocalhost(host string) bool {
	h := host
	if name, _, err := net.SplitHostPort(host); err == nil {
		h = name
	}
	h = strings.Trim(strings.ToLower(h), "[]")
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// MaskURI returns the URI with its token replaced by ***, safe to log.
// Unparseable input is never echoed back, since it may contain a token.
func MaskURI(raw string) string {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" {
		return "[invalid URI]"
	}
	if u.User == nil {
		return trimmed
	}
	// Replace the userinfo by hand: url.User("***") would
	// percent-encode the asterisks.
	schemeEnd := strings.Index(trimmed, "://")
	if schemeEnd < 0 {
		return "[invalid URI]"
	}
	rest := trimmed[schemeEnd+3:]
	authority := rest
	if end := strings.IndexAny(rest, "/?#"); end >= 0 {
		authority = rest[:end]
	}
	at := strings.LastIndex(authority, "@")
	if at < 0 {
		return "[invalid URI]"
	}
	return trimmed[:schemeEnd+3] + "***" + rest[at:]
}
