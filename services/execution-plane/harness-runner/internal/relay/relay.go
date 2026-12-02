// Package relay gives agent CLIs in the sandbox access to models through the MSN model gateway (docs/04 §6 "model
// relay"): per session the harness mints a short-lived gateway session token scoped to (tenant, task, session) with its
// service token, and the CLI gets ANTHROPIC_BASE_URL (gateway as seen from the sandbox, via the egress proxy) +
// ANTHROPIC_AUTH_TOKEN. Provider keys never enter the sandbox; the gateway routes `claude-*` model names to the
// tenant's configured provider (e.g. DeepSeek's Anthropic-compatible API).
package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Minter mints and caches gateway session tokens.
type Minter struct {
	GatewayURL   string // host-visible gateway base URL (mint endpoint)
	ServiceToken string // harness service token of the gateway
	PublicURL    string // gateway base URL as seen from inside the sandbox
	TTL          time.Duration
	HTTP         *http.Client
	Now          func() time.Time

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	token string
	exp   time.Time
}

// Enabled reports whether the relay is configured.
func (m *Minter) Enabled() bool {
	return m != nil && m.GatewayURL != "" && m.ServiceToken != "" && m.PublicURL != ""
}

func (m *Minter) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

// Token returns a valid session token (re-minted when less than 5 minutes remain).
func (m *Minter) Token(ctx context.Context, tenant, task, session string) (string, error) {
	key := tenant + "\x00" + task + "\x00" + session
	m.mu.Lock()
	if c, ok := m.cache[key]; ok && c.exp.Sub(m.now()) > 5*time.Minute {
		m.mu.Unlock()
		return c.token, nil
	}
	m.mu.Unlock()
	ttl := m.TTL
	if ttl <= 0 || ttl > time.Hour {
		ttl = time.Hour
	}
	body, _ := json.Marshal(map[string]any{"tenant_id": tenant, "task_id": task, "session_id": session, "ttl_s": int(ttl.Seconds())})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(m.GatewayURL, "/")+"/v1/relay/session-tokens", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("authorization", "Bearer "+m.ServiceToken)
	req.Header.Set("content-type", "application/json")
	hc := m.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("model relay: mint session token: %w", err)
	}
	defer resp.Body.Close()
	var out struct {
		Token     string `json:"token"`
		ExpiresAt string `json:"expires_at"`
	}
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("model relay: mint session token: HTTP %d", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out.Token == "" {
		return "", fmt.Errorf("model relay: invalid mint response")
	}
	exp := m.now().Add(ttl)
	if t, err := time.Parse(time.RFC3339, out.ExpiresAt); err == nil {
		exp = t
	}
	m.mu.Lock()
	if m.cache == nil {
		m.cache = map[string]cached{}
	}
	m.cache[key] = cached{out.Token, exp}
	m.mu.Unlock()
	return out.Token, nil
}

// Env is the CLI environment for one session (empty when the relay is disabled or minting failed).
func (m *Minter) Env(ctx context.Context, tenant, task, session string) (map[string]string, error) {
	if !m.Enabled() {
		return nil, nil
	}
	tok, err := m.Token(ctx, tenant, task, session)
	if err != nil {
		return nil, err
	}
	return map[string]string{
		"ANTHROPIC_BASE_URL":   strings.TrimRight(m.PublicURL, "/"),
		"ANTHROPIC_AUTH_TOKEN": tok,
		// the gateway decides the real model; keep Claude Code from calling anything but the relay
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
		"DISABLE_AUTOUPDATER":                      "1",
	}, nil
}
