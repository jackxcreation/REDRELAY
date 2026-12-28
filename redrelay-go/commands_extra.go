package redrelay

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"regexp"
	"strings"
)

var rateLimit429Re = regexp.MustCompile(`(?i)rate limit`)

func isTokenRateLimit429(err error) bool {
	var hubErr *Error
	if errors.As(err, &hubErr) {
		return hubErr.StatusCode == 429 && rateLimit429Re.MatchString(hubErr.Message)
	}
	return false
}

func computeRateLimitJitterMs(attempt, baseMs, maxMs int) int {
	if baseMs < 50 {
		baseMs = 50
	}
	if maxMs < 200 {
		maxMs = 2000
	}
	spread := 300 - baseMs
	if spread < 1 {
		spread = 1
	}
	jitter := baseMs + rand.Intn(spread+1)
	delay := jitter << attempt
	if delay > maxMs {
		return maxMs
	}
	return delay
}

// Delete is an alias for Del matching Python delete().
func (c *Client) Delete(ctx context.Context, keys ...string) (int64, error) {
	return c.Del(ctx, keys...)
}

// HDel deletes one or more hash fields and returns the count removed.
func (c *Client) HDel(ctx context.Context, key string, fields ...string) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if len(fields) == 0 {
		return 0, errors.New("redrelay: HDEL needs at least one field")
	}
	args := make([]any, 0, len(fields)+2)
	args = append(args, "HDEL", key)
	for _, f := range fields {
		if f == "" {
			return 0, errors.New("redrelay: empty hash field")
		}
		args = append(args, f)
	}
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// LPop removes and returns the first element of a list, or nil when empty.
func (c *Client) LPop(ctx context.Context, key string) (any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	return c.Cmd(ctx, "LPOP", key)
}

// RPop removes and returns the last element of a list, or nil when empty.
func (c *Client) RPop(ctx context.Context, key string) (any, error) {
	if err := requireKey(key); err != nil {
		return nil, err
	}
	return c.Cmd(ctx, "RPOP", key)
}

// SRem removes members from a set and returns how many were removed.
func (c *Client) SRem(ctx context.Context, key string, members ...any) (int64, error) {
	if err := requireKey(key); err != nil {
		return 0, err
	}
	if len(members) == 0 {
		return 0, errors.New("redrelay: SREM needs at least one member")
	}
	args := make([]any, 0, len(members)+2)
	args = append(args, "SREM", key)
	args = append(args, members...)
	res, err := c.Cmd(ctx, args...)
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// Keys returns all keys matching pattern (default "*").
func (c *Client) Keys(ctx context.Context, pattern string) ([]any, error) {
	if strings.TrimSpace(pattern) == "" {
		pattern = "*"
	}
	res, err := c.Cmd(ctx, "KEYS", pattern)
	if err != nil {
		return nil, err
	}
	return toSlice(res)
}

// Scan iterates the keyspace using cursor with optional MATCH pattern and COUNT.
func (c *Client) Scan(ctx context.Context, cursor int64, match string, count int64) (any, error) {
	args := []any{"SCAN", cursor}
	if match != "" {
		args = append(args, "MATCH", match)
	}
	if count > 0 {
		args = append(args, "COUNT", count)
	}
	return c.Cmd(ctx, args...)
}

// Subscribe sends SUBSCRIBE for one or more channels.
func (c *Client) Subscribe(ctx context.Context, channels ...string) (any, error) {
	if len(channels) == 0 {
		return nil, errors.New("redrelay: SUBSCRIBE needs at least one channel")
	}
	args := make([]any, 0, len(channels)+1)
	args = append(args, "SUBSCRIBE")
	for _, ch := range channels {
		if ch == "" {
			return nil, errors.New("redrelay: empty channel")
		}
		args = append(args, ch)
	}
	return c.Cmd(ctx, args...)
}

// DBSize returns the number of keys in the current database.
func (c *Client) DBSize(ctx context.Context) (int64, error) {
	res, err := c.Cmd(ctx, "DBSIZE")
	if err != nil {
		return 0, err
	}
	return toInt64(res)
}

// FlushDB removes all keys in the current database.
func (c *Client) FlushDB(ctx context.Context) (any, error) {
	return c.Cmd(ctx, "FLUSHDB")
}

// Info returns Redis INFO output, optionally scoped to one section.
func (c *Client) Info(ctx context.Context, sections ...string) (string, error) {
	var res any
	var err error
	if len(sections) > 0 && strings.TrimSpace(sections[0]) != "" {
		res, err = c.Cmd(ctx, "INFO", sections[0])
	} else {
		res, err = c.Cmd(ctx, "INFO")
	}
	if err != nil {
		return "", err
	}
	if res == nil {
		return "", nil
	}
	if s, ok := res.(string); ok {
		return s, nil
	}
	return fmt.Sprintf("%v", res), nil
}
