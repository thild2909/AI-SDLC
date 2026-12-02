package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// Per-sandbox egress enforcement (docs/03 §8.2, docs/04 §2.1). When ManagerOptions.Egress is set, every proxy-mode
// sandbox is registered with the egress proxy (cmd/egress-proxy) before it starts: the proxy learns the sandbox's
// bound egress rules (method + host + path DSL, matched by the Rust guard with DNS pinning) and its credential
// bindings, and the sandbox gets a proxy URL carrying a per-sandbox credential (`http://<sandbox_id>:<token>@proxy`).
// The proxy identifies the sandbox by that credential, denies by default, and swaps credential placeholders for real
// secrets only for allowed destinations. Registration failure ⇒ no sandbox (fail closed).

// CredentialGrant asks for a secret to be usable from a sandbox WITHOUT entering it: the sandbox env var Env gets a
// placeholder `msn_cred_<random>`; the egress proxy substitutes the secret named SecretRef only in auth headers of
// requests to HostPattern/PathPattern with Methods (guard SubstituteCredentials).
type CredentialGrant struct {
	Env         string        // env var receiving the placeholder (e.g. GITHUB_TOKEN)
	HostPattern string        // exact DNS host or *.suffix
	PathPattern string        // egress-DSL path ("/repos/acme/**"); "" = any
	Methods     []string      // "" = any
	SecretRef   string        // resolved by the proxy's secret provider (env / mounted dir / vault)
	TTL         time.Duration // 0 ⇒ sandbox TTL
}

// CredentialBinding is a registered placeholder binding (wire format of the proxy admin API).
type CredentialBinding struct {
	Placeholder   string   `json:"placeholder"`
	HostPattern   string   `json:"host_pattern"`
	PathPattern   string   `json:"path_pattern,omitempty"`
	Methods       []string `json:"methods,omitempty"`
	SecretRef     string   `json:"secret_ref"`
	ExpiresAtUnix int64    `json:"expires_at_unix"`
}

// EgressRegistration is what the proxy needs to enforce one sandbox's egress (wire format: PUT /v1/sandboxes/{id}).
type EgressRegistration struct {
	SandboxID   string              `json:"sandbox_id"`
	Token       string              `json:"token"`
	TenantID    string              `json:"tenant_id"`
	TaskID      string              `json:"task_id"`
	ProfileID   ProfileID           `json:"profile_id"`
	Rules       []string            `json:"rules"`
	Credentials []CredentialBinding `json:"credentials,omitempty"`
	ExpiresAt   time.Time           `json:"expires_at"`
}

// EgressSummary is returned when a sandbox is unregistered (DELETE): decision counts and the last denials, so the
// harness can journal what the sandbox tried to reach.
type EgressSummary struct {
	Allowed     int              `json:"allowed"`
	Denied      int              `json:"denied"`
	Substituted int              `json:"substituted"`
	LastDenied  []EgressDecision `json:"last_denied,omitempty"`
}

// EgressDecision is one proxy decision (no query strings, no header values, no secrets).
type EgressDecision struct {
	At          time.Time `json:"at"`
	Method      string    `json:"method"`
	Host        string    `json:"host"`
	Path        string    `json:"path"`
	Allowed     bool      `json:"allowed"`
	Reason      string    `json:"reason"`
	MatchedRule string    `json:"matched_rule,omitempty"`
}

// EgressRegistrar registers sandboxes with the egress proxy.
type EgressRegistrar interface {
	Register(ctx context.Context, r EgressRegistration) error
	Unregister(ctx context.Context, sandboxID string) (*EgressSummary, error)
}

var envNameRe = regexp.MustCompile(`^[A-Z_][A-Z0-9_]{0,63}$`)

const placeholderAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

// NewPlaceholder returns a fresh `msn_cred_<32 alnum>` placeholder (the guard's placeholder grammar).
func NewPlaceholder() string { return "msn_cred_" + randAlnum(32) }

// NewProxyToken returns a per-sandbox proxy credential.
func NewProxyToken() string { return randAlnum(40) }

func randAlnum(n int) string {
	b := make([]byte, n)
	max := big.NewInt(int64(len(placeholderAlphabet)))
	for i := range b {
		x, err := rand.Int(rand.Reader, max)
		if err != nil {
			panic(err) // crypto/rand never fails on supported platforms
		}
		b[i] = placeholderAlphabet[x.Int64()]
	}
	return string(b)
}

// ProxyURLWithCredential embeds the per-sandbox credential in the proxy URL (userinfo is honoured by curl, git, pip,
// npm, node/undici and Playwright via HTTP(S)_PROXY).
func ProxyURLWithCredential(proxyURL, sandboxID, token string) (string, error) {
	u, err := url.Parse(proxyURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("egress proxy URL %q must be http(s)://host:port", proxyURL)
	}
	u.User = url.UserPassword(sandboxID, token)
	return u.String(), nil
}

// bindCredentials turns grants into placeholder bindings and the env the sandbox sees.
func bindCredentials(grants []CredentialGrant, expires time.Time, now time.Time) ([]CredentialBinding, map[string]string, error) {
	var out []CredentialBinding
	env := map[string]string{}
	for i, g := range grants {
		if !envNameRe.MatchString(g.Env) {
			return nil, nil, fmt.Errorf("credential grant %d: invalid env name %q", i, g.Env)
		}
		if _, dup := env[g.Env]; dup {
			return nil, nil, fmt.Errorf("credential grant %d: env %s granted twice", i, g.Env)
		}
		if g.HostPattern == "" || strings.ContainsAny(g.HostPattern, "/ \t\r\n") || g.SecretRef == "" {
			return nil, nil, fmt.Errorf("credential grant %d: host pattern and secret ref are required", i)
		}
		exp := expires
		if g.TTL > 0 && now.Add(g.TTL).Before(exp) {
			exp = now.Add(g.TTL)
		}
		ph := NewPlaceholder()
		out = append(out, CredentialBinding{Placeholder: ph, HostPattern: strings.ToLower(g.HostPattern), PathPattern: g.PathPattern,
			Methods: g.Methods, SecretRef: g.SecretRef, ExpiresAtUnix: exp.Unix()})
		env[g.Env] = ph
	}
	return out, env, nil
}

// HTTPEgressRegistrar talks to the egress proxy admin API (cmd/egress-proxy, MSN_EGRESS_ADMIN_LISTEN).
type HTTPEgressRegistrar struct {
	BaseURL string // e.g. http://egress-proxy:3129
	Token   string // MSN_EGRESS_ADMIN_TOKEN
	Client  *http.Client
}

func (h *HTTPEgressRegistrar) client() *http.Client {
	if h.Client != nil {
		return h.Client
	}
	return &http.Client{Timeout: 10 * time.Second}
}

func (h *HTTPEgressRegistrar) do(ctx context.Context, method, id string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(h.BaseURL, "/")+"/v1/sandboxes/"+url.PathEscape(id), rd)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if h.Token != "" {
		req.Header.Set("Authorization", "Bearer "+h.Token)
	}
	resp, err := h.client().Do(req)
	if err != nil {
		return herr.Wrap(herr.UpstreamTransient, err, "egress proxy admin %s", method)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return herr.New(herr.UpstreamBroken, "egress proxy admin %s: HTTP %d: %s", method, resp.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil && len(data) > 0 {
		return json.Unmarshal(data, out)
	}
	return nil
}

func (h *HTTPEgressRegistrar) Register(ctx context.Context, r EgressRegistration) error {
	return h.do(ctx, http.MethodPut, r.SandboxID, r, nil)
}

func (h *HTTPEgressRegistrar) Unregister(ctx context.Context, sandboxID string) (*EgressSummary, error) {
	var s EgressSummary
	if err := h.do(ctx, http.MethodDelete, sandboxID, nil, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// EgressCAPath is where the egress proxy's interception CA is mounted in proxy-mode sandboxes.
const EgressCAPath = "/etc/msn/egress-ca.pem"

// EgressCAEnv makes common toolchains trust the egress proxy CA (every HTTPS connection of a proxy-mode sandbox is
// terminated by the proxy, so the proxy CA is the only trust anchor needed).
func EgressCAEnv() map[string]string {
	return map[string]string{"MSN_EGRESS_CA_FILE": EgressCAPath, "SSL_CERT_FILE": EgressCAPath, "NODE_EXTRA_CA_CERTS": EgressCAPath,
		"REQUESTS_CA_BUNDLE": EgressCAPath, "CURL_CA_BUNDLE": EgressCAPath, "GIT_SSL_CAINFO": EgressCAPath, "PIP_CERT": EgressCAPath}
}

// EgressEnv is the harness-side egress proxy configuration (read from the environment by cmd/harness-runner).
type EgressEnv struct {
	AdminURL    string // MSN_HARNESS_EGRESS_ADMIN_URL: egress proxy admin API (e.g. http://msn-egress-proxy:3129)
	AdminToken  string // MSN_HARNESS_EGRESS_ADMIN_TOKEN
	CAFile      string // MSN_HARNESS_EGRESS_CA_FILE: host path of the proxy CA (Docker driver bind mount)
	CAConfigMap string // MSN_HARNESS_K8S_EGRESS_CA_CONFIGMAP: ConfigMap with ca.pem (Kubernetes driver)
	ProxyPolicy string // MSN_HARNESS_K8S_EGRESS_PROXY_POLICY: NetworkPolicy opening DNS + proxy ("" ⇒ <egress policy>-proxy)
	// Require (MSN_HARNESS_REQUIRE_EGRESS_ENFORCEMENT): refuse to start with a proxy URL but no per-sandbox registration.
	Require bool
}

// EgressEnvFromEnv reads EgressEnv.
func EgressEnvFromEnv() EgressEnv {
	e := EgressEnv{AdminURL: os.Getenv("MSN_HARNESS_EGRESS_ADMIN_URL"), AdminToken: os.Getenv("MSN_HARNESS_EGRESS_ADMIN_TOKEN"),
		CAFile: os.Getenv("MSN_HARNESS_EGRESS_CA_FILE"), CAConfigMap: os.Getenv("MSN_HARNESS_K8S_EGRESS_CA_CONFIGMAP"),
		ProxyPolicy: os.Getenv("MSN_HARNESS_K8S_EGRESS_PROXY_POLICY")}
	switch strings.ToLower(os.Getenv("MSN_HARNESS_REQUIRE_EGRESS_ENFORCEMENT")) {
	case "1", "true", "yes", "on":
		e.Require = true
	}
	return e
}
