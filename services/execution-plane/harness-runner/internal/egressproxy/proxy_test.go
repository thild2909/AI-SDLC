package egressproxy

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// fakeGuard emulates the Rust guard closely enough for proxy behaviour tests: rule = "M1,M2 host[:port]/path…" with a
// trailing "/**" wildcard; substitution replaces placeholders in Authorization only within host scope.
type fakeGuard struct {
	mu      sync.Mutex
	fail    error
	checks  []string
	gotIPs  [][]string
	substIn []SubstituteInput
}

func (f *fakeGuard) CheckEgress(_ context.Context, rules []string, method, raw string, ips []string) (Verdict, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return Verdict{}, f.fail
	}
	f.checks = append(f.checks, method+" "+raw)
	f.gotIPs = append(f.gotIPs, ips)
	u, err := url.Parse(raw)
	if err != nil {
		return Verdict{Reason: "bad url"}, nil
	}
	for _, r := range rules {
		fs := strings.Fields(r)
		methods, target := fs[0], fs[1]
		hp, path, _ := strings.Cut(target, "/")
		path = "/" + path
		okM := methods == "*"
		for _, m := range strings.Split(methods, ",") {
			okM = okM || m == method
		}
		host := u.Host
		if !strings.Contains(hp, ":") {
			host = u.Hostname()
		}
		okP := path == u.Path || (strings.HasSuffix(path, "/**") && strings.HasPrefix(u.Path+"/", strings.TrimSuffix(path, "**")))
		if okM && hp == host && okP {
			return Verdict{Allowed: true, Reason: "allowed", MatchedRule: r}, nil
		}
	}
	return Verdict{Reason: fmt.Sprintf("no allowlist rule matches %s %s", method, raw)}, nil
}

func (f *fakeGuard) Substitute(_ context.Context, in SubstituteInput) (SubstituteOutput, error) {
	f.mu.Lock()
	f.substIn = append(f.substIn, in)
	f.mu.Unlock()
	if f.fail != nil {
		return SubstituteOutput{}, f.fail
	}
	u, _ := url.Parse(in.URL)
	out := map[string]string{}
	n := 0
	for k, v := range in.Headers {
		if !strings.Contains(v, "msn_cred_") {
			out[k] = v
			continue
		}
		if k != "Authorization" {
			return SubstituteOutput{Reason: "placeholder not allowed in header " + k}, nil
		}
		for _, b := range in.Bindings {
			if strings.Contains(v, b.Placeholder) {
				if b.HostPattern != u.Hostname() {
					return SubstituteOutput{Reason: "host " + u.Hostname() + " outside credential scope"}, nil
				}
				v = strings.ReplaceAll(v, b.Placeholder, in.Secrets[b.SecretRef])
				n++
			}
		}
		if strings.Contains(v, "msn_cred_") {
			return SubstituteOutput{Reason: "unknown or revoked credential placeholder"}, nil
		}
		out[k] = v
	}
	return SubstituteOutput{OK: true, Headers: out, Substituted: n}, nil
}

const (
	secret = "ghp_REALSECRETVALUE0123456789abcdef"
	ph     = "msn_cred_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH"
	tok    = "proxy-token-0123456789abcdef0123"
)

type rig struct {
	proxy    *httptest.Server
	p        *Proxy
	reg      *Registry
	guard    *fakeGuard
	upstream *httptest.Server
	upHost   string // example.test:<port>
	hits     []*http.Request
	mu       sync.Mutex
}

func newRig(t *testing.T, tlsUp bool, mut func(*Options), rules ...string) *rig {
	t.Helper()
	g := &rig{guard: &fakeGuard{}, reg: NewRegistry(nil)}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		g.hits = append(g.hits, r.Clone(context.Background()))
		g.mu.Unlock()
		switch r.URL.Path {
		case "/echo":
			// a hostile/buggy upstream echoing the credential back in headers and body
			w.Header().Set("X-Echo", r.Header.Get("Authorization"))
			_, _ = io.WriteString(w, "you sent: "+r.Header.Get("Authorization"))
		case "/gzip":
			w.Header().Set("Content-Encoding", "gzip")
			zw := gzip.NewWriter(w)
			_, _ = io.WriteString(zw, r.Header.Get("Authorization"))
			_ = zw.Close()
		default:
			_, _ = io.WriteString(w, "ok "+r.URL.Path)
		}
	})
	if tlsUp {
		g.upstream = httptest.NewTLSServer(h)
	} else {
		g.upstream = httptest.NewServer(h)
	}
	t.Cleanup(g.upstream.Close)
	_, port, _ := net.SplitHostPort(g.upstream.Listener.Addr().String())
	g.upHost = "example.com:" + port
	for i, r := range rules {
		rules[i] = strings.ReplaceAll(r, "{up}", g.upHost)
	}
	o := Options{Registry: g.reg, Checker: g.guard, Subst: g.guard, Secrets: EnvSecrets{Lookup: func(k string) (string, bool) {
		return secret, k == "MSN_EGRESS_SECRET_GITHUB_ACME"
	}}, Resolve: func(_ context.Context, host string) ([]string, error) {
		if host == "example.com" {
			return []string{"127.0.0.1"}, nil
		}
		return nil, errors.New("nxdomain")
	}, Metrics: NewMetrics()}
	if tlsUp {
		pool := x509.NewCertPool()
		pool.AddCert(g.upstream.Certificate())
		o.UpstreamRoots = pool
	}
	if mut != nil {
		mut(&o)
	}
	p, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	g.p = p
	g.proxy = httptest.NewServer(p)
	t.Cleanup(g.proxy.Close)
	if err := g.reg.Put(sandbox.EgressRegistration{SandboxID: "sbx_1", Token: tok, TenantID: "t_acme", TaskID: "k_1", ProfileID: sandbox.DevBuild,
		Rules: rules, ExpiresAt: time.Now().Add(time.Hour),
		Credentials: []sandbox.CredentialBinding{{Placeholder: ph, HostPattern: "example.com", SecretRef: "github-acme", ExpiresAtUnix: time.Now().Add(time.Hour).Unix()}}}); err != nil {
		t.Fatal(err)
	}
	return g
}

func (g *rig) client(t *testing.T, user, pass string, caPool *x509.CertPool) *http.Client {
	t.Helper()
	pu, _ := url.Parse(g.proxy.URL)
	if user != "" {
		pu.User = url.UserPassword(user, pass)
	}
	tr := &http.Transport{Proxy: http.ProxyURL(pu), DisableCompression: true}
	if caPool != nil {
		tr.TLSClientConfig = &tls.Config{RootCAs: caPool}
	}
	return &http.Client{Transport: tr, Timeout: 10 * time.Second}
}

func get(t *testing.T, c *http.Client, method, u string, hdr map[string]string) (int, string, http.Header) {
	t.Helper()
	req, _ := http.NewRequest(method, u, nil)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := c.Do(req)
	if err != nil {
		return 0, err.Error(), nil
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b), resp.Header
}

func TestProxyDenyByDefaultAndAuth(t *testing.T) {
	g := newRig(t, false, nil, "GET {up}/repos/acme/**")
	up := "http://" + g.upHost
	// no credential ⇒ 407; wrong token ⇒ 407
	if code, _, _ := get(t, g.client(t, "", "", nil), "GET", up+"/repos/acme/x", nil); code != http.StatusProxyAuthRequired {
		t.Fatalf("anonymous: %d", code)
	}
	if code, _, _ := get(t, g.client(t, "sbx_1", "wrong-token-xxxxxxxxxxxxxxxxxx", nil), "GET", up+"/repos/acme/x", nil); code != http.StatusProxyAuthRequired {
		t.Fatalf("bad token: %d", code)
	}
	c := g.client(t, "sbx_1", tok, nil)
	code, body, _ := get(t, c, "GET", up+"/repos/acme/x", nil)
	if code != 200 || body != "ok /repos/acme/x" {
		t.Fatalf("allowed: %d %s", code, body)
	}
	if g.hits[0].Header.Get("Proxy-Authorization") != "" {
		t.Fatal("proxy credential forwarded upstream")
	}
	// the guard got the resolved addresses (DNS pinning) for the request URL
	if len(g.guard.gotIPs) == 0 || g.guard.gotIPs[0][0] != "127.0.0.1" {
		t.Fatal("resolved IPs not passed to the guard", g.guard.gotIPs)
	}
	// other path, other method, other host ⇒ denied without reaching upstream
	for _, tc := range []struct{ m, u string }{{"GET", up + "/repos/other/x"}, {"POST", up + "/repos/acme/x"}, {"GET", "http://unknown.test/"}} {
		if code, body, _ := get(t, c, tc.m, tc.u, nil); code != http.StatusForbidden || !strings.Contains(body, "egress denied") {
			t.Fatalf("%s %s: %d %s", tc.m, tc.u, code, body)
		}
	}
	if len(g.hits) != 1 {
		t.Fatalf("denied requests reached upstream: %d", len(g.hits))
	}
	s, ok := g.reg.Delete("sbx_1")
	if !ok || s.Allowed != 1 || s.Denied != 3 || len(s.LastDenied) != 3 {
		t.Fatalf("summary %+v", s)
	}
	// unregistered ⇒ 407
	if code, _, _ := get(t, c, "GET", up+"/repos/acme/x", nil); code != http.StatusProxyAuthRequired {
		t.Fatalf("after unregister: %d", code)
	}
}

func TestProxyFailsClosedWhenGuardDown(t *testing.T) {
	g := newRig(t, false, nil, "GET {up}/**")
	g.guard.fail = errors.New("connection refused")
	code, _, _ := get(t, g.client(t, "sbx_1", tok, nil), "GET", "http://"+g.upHost+"/x", nil)
	if code != http.StatusServiceUnavailable || len(g.hits) != 0 {
		t.Fatalf("guard down: %d hits %d", code, len(g.hits))
	}
}

func TestCredentialSubstitutionNeverLeaks(t *testing.T) {
	g := newRig(t, false, nil, "GET {up}/**")
	c := g.client(t, "sbx_1", tok, nil)
	up := "http://" + g.upHost
	code, body, hdr := get(t, c, "GET", up+"/echo", map[string]string{"Authorization": "token " + ph})
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	// upstream got the real secret …
	if got := g.hits[0].Header.Get("Authorization"); got != "token "+secret {
		t.Fatalf("upstream auth %q", got)
	}
	// … the sandbox never sees it, even when the upstream echoes it
	if strings.Contains(body, secret) || strings.Contains(hdr.Get("X-Echo"), secret) || !strings.Contains(body, Redacted) {
		t.Fatalf("secret leaked back: body=%q hdr=%q", body, hdr.Get("X-Echo"))
	}
	// tenant/task scope was bound by the proxy, not the sandbox
	in := g.guard.substIn[0]
	if in.Headers["X-Msn-Tenant-Id"] != "t_acme" || in.Bindings[0].TaskID != "k_1" || in.Secrets["github-acme"] != secret {
		t.Fatalf("subst input %+v", in)
	}
	if strings.Contains(g.hits[0].Header.Get("X-Msn-Tenant-Id"), "t_acme") {
		t.Fatal("scope header forwarded")
	}
	// compressed echo of a credentialed request is refused (cannot be scrubbed)
	if code, body, _ := get(t, c, "GET", up+"/gzip", map[string]string{"Authorization": "token " + ph}); code != http.StatusBadGateway || strings.Contains(body, secret) {
		t.Fatalf("gzip: %d %q", code, body)
	}
	// placeholder in a non-auth header, in the URL, unknown placeholder ⇒ denied, upstream untouched
	n := len(g.hits)
	for _, tc := range []struct {
		u string
		h map[string]string
	}{
		{up + "/x", map[string]string{"X-Token": ph}},
		{up + "/x?t=" + ph, nil},
		{up + "/x", map[string]string{"Authorization": "token msn_cred_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"}},
	} {
		if code, body, _ := get(t, c, "GET", tc.u, tc.h); code != http.StatusForbidden || strings.Contains(body, secret) {
			t.Fatalf("%s %v: %d %s", tc.u, tc.h, code, body)
		}
	}
	if len(g.hits) != n {
		t.Fatal("denied credentialed request reached upstream")
	}
}

func TestCredentialOutOfScopeHostDenied(t *testing.T) {
	g := newRig(t, false, nil, "GET {up}/**", "GET other.test/**")
	c := g.client(t, "sbx_1", tok, nil)
	g.p.o.Resolve = func(context.Context, string) ([]string, error) { return []string{"127.0.0.1"}, nil }
	_, port, _ := net.SplitHostPort(g.upHost)
	code, body, _ := get(t, c, "GET", "http://other.test:"+port+"/x", map[string]string{"Authorization": "Bearer " + ph})
	if code != http.StatusForbidden || strings.Contains(body, secret) || len(g.hits) != 0 {
		t.Fatalf("out of scope: %d %s hits=%d", code, body, len(g.hits))
	}
}

func TestInterceptEnforcesInsideTLS(t *testing.T) {
	ca, _, _, err := GenerateCA("test CA")
	if err != nil {
		t.Fatal(err)
	}
	g := newRig(t, true, func(o *Options) { o.CA = ca }, "GET {up}/repos/acme/**")
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca.CertPEM())
	c := g.client(t, "sbx_1", tok, pool)
	up := "https://" + g.upHost
	code, body, _ := get(t, c, "GET", up+"/repos/acme/x", nil)
	if code != 200 || body != "ok /repos/acme/x" {
		t.Fatalf("mitm allowed: %d %s", code, body)
	}
	if code, _, _ := get(t, c, "GET", up+"/admin", nil); code != http.StatusForbidden {
		t.Fatalf("path inside TLS not enforced: %d", code)
	}
	if code, _, _ := get(t, c, "POST", up+"/repos/acme/x", nil); code != http.StatusForbidden {
		t.Fatalf("method inside TLS not enforced: %d", code)
	}
	// credential substitution works inside TLS and does not leak
	code, body, _ = get(t, c, "GET", up+"/repos/acme/echo", map[string]string{"Authorization": "token " + ph})
	if code != 200 || strings.Contains(body, secret) {
		t.Fatalf("mitm credential: %d %s", code, body)
	}
	if g.hits[len(g.hits)-1].Header.Get("Authorization") != "token "+secret {
		t.Fatal("secret not substituted inside TLS")
	}
}

func TestConnectWithoutCA(t *testing.T) {
	g := newRig(t, true, nil, "GET {up}/repos/**")
	pool := x509.NewCertPool()
	pool.AddCert(g.upstream.Certificate())
	c := g.client(t, "sbx_1", tok, pool)
	if code, body, _ := get(t, c, "GET", "https://"+g.upHost+"/repos/x", nil); code == 200 {
		t.Fatalf("CONNECT admitted without interception: %s", body)
	}
	// opaque tunnels: only for whole-host rules
	g2 := newRig(t, true, func(o *Options) { o.OpaqueTunnels = true }, "GET {up}/repos/**")
	c2 := g2.client(t, "sbx_1", tok, pool)
	if code, _, _ := get(t, c2, "GET", "https://"+g2.upHost+"/repos/x", nil); code == 200 {
		t.Fatal("opaque tunnel admitted for a path-scoped rule")
	}
	g3 := newRig(t, true, func(o *Options) { o.OpaqueTunnels = true }, "GET,POST {up}/**")
	c3 := g3.client(t, "sbx_1", tok, pool)
	if code, body, _ := get(t, c3, "GET", "https://"+g3.upHost+"/anything", nil); code != 200 {
		t.Fatalf("opaque tunnel for a whole-host rule: %d %s", code, body)
	}
}

func TestInfraHostsBypassRulesButNotAuth(t *testing.T) {
	var g *rig
	g = newRig(t, false, func(o *Options) { o.InfraHosts = []string{"relay.internal:4000"} })
	g.p.o.Dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == "relay.internal:4000" {
			addr = g.upstream.Listener.Addr().String()
		}
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}
	c := g.client(t, "sbx_1", tok, nil)
	if code, body, _ := get(t, c, "POST", "http://relay.internal:4000/v1/messages", nil); code != 200 {
		t.Fatalf("infra: %d %s", code, body)
	}
	if len(g.guard.checks) != 0 {
		t.Fatal("infra host went through rule matching")
	}
	// placeholders are never substituted toward infrastructure
	if code, _, _ := get(t, c, "POST", "http://relay.internal:4000/v1/messages", map[string]string{"Authorization": "Bearer " + ph}); code != http.StatusForbidden {
		t.Fatalf("infra credential: %d", code)
	}
	if code, _, _ := get(t, g.client(t, "", "", nil), "POST", "http://relay.internal:4000/v1/messages", nil); code != http.StatusProxyAuthRequired {
		t.Fatal("infra without auth")
	}
}

func TestScrubWriterAcrossWrites(t *testing.T) {
	var out bytes.Buffer
	w := newScrubWriter(&out, []string{"SECRETVALUE", "abc"})
	in := "xxSECRETVALUEyyabcSECRET" + "VALUEzz"
	for i := 0; i < len(in); i++ {
		_, _ = w.Write([]byte{in[i]})
	}
	_ = w.Close()
	if strings.Contains(out.String(), "SECRETVALUE") || strings.Contains(out.String(), "abc") || out.String() != "xx"+Redacted+"yy"+Redacted+Redacted+"zz" {
		t.Fatalf("scrubbed %q", out.String())
	}
}

func TestAdminAPIWithHarnessRegistrar(t *testing.T) {
	reg := NewRegistry(nil)
	srv := httptest.NewServer(AdminHandler(reg, nil, NewMetrics(), "admin-token"))
	defer srv.Close()
	h := &sandbox.HTTPEgressRegistrar{BaseURL: srv.URL, Token: "admin-token"}
	r := sandbox.EgressRegistration{SandboxID: "sbx_9", Token: tok, TenantID: "t", TaskID: "k", ProfileID: sandbox.BrowserQA,
		Rules: []string{"GET,POST preview.acme.dev/**"}, ExpiresAt: time.Now().Add(time.Minute)}
	if err := h.Register(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if got, ok := reg.Authenticate("sbx_9", tok); !ok || got.Rules[0] != "GET,POST preview.acme.dev/**" || got.Token != "" {
		t.Fatal("registration not stored (or token kept in clear)", got)
	}
	if _, err := (&sandbox.HTTPEgressRegistrar{BaseURL: srv.URL, Token: "nope"}).Unregister(context.Background(), "sbx_9"); err == nil {
		t.Fatal("admin without token")
	}
	if _, err := h.Unregister(context.Background(), "sbx_9"); err != nil {
		t.Fatal(err)
	}
	r.ExpiresAt = time.Now().Add(-time.Second)
	if err := h.Register(context.Background(), r); err == nil {
		t.Fatal("expired registration accepted")
	}
}

func TestRegistryExpiry(t *testing.T) {
	now := time.Now()
	reg := NewRegistry(func() time.Time { return now })
	_ = reg.Put(sandbox.EgressRegistration{SandboxID: "sbx_1", Token: tok, TenantID: "t", TaskID: "k", ExpiresAt: now.Add(time.Minute)})
	if _, ok := reg.Authenticate("sbx_1", tok); !ok {
		t.Fatal("live registration")
	}
	now = now.Add(2 * time.Minute)
	if _, ok := reg.Authenticate("sbx_1", tok); ok || reg.Len() != 0 {
		t.Fatal("expired registration still authenticates")
	}
}

func TestWholeHostMethod(t *testing.T) {
	for _, tc := range []struct {
		rules []string
		host  string
		ok    bool
	}{
		{[]string{"GET,POST preview.acme.dev/**"}, "preview.acme.dev", true},
		{[]string{"GET preview.acme.dev"}, "preview.acme.dev", true},
		{[]string{"GET preview.acme.dev/api/**"}, "preview.acme.dev", false},
		{[]string{"GET *.acme.dev/**"}, "x.acme.dev", true},
		{[]string{"GET *.acme.dev/**"}, "a.b.acme.dev", false},
		{[]string{"GET preview.acme.dev:8443/**"}, "preview.acme.dev", false},
	} {
		if _, ok := wholeHostMethod(tc.rules, tc.host, "443"); ok != tc.ok {
			t.Errorf("%v %s: %v", tc.rules, tc.host, ok)
		}
	}
}

func TestSecretProviders(t *testing.T) {
	dir := t.TempDir()
	e := EnvSecrets{Lookup: func(k string) (string, bool) {
		m := map[string]string{"MSN_EGRESS_SECRET_T_ACME__GITHUB": "tenant", "MSN_EGRESS_SECRET_GITHUB": "global"}
		v, ok := m[k]
		return v, ok
	}}
	if s, _ := e.Secret(context.Background(), "t_acme", "github"); s != "tenant" {
		t.Fatal(s)
	}
	if s, _ := e.Secret(context.Background(), "t_other", "github"); s != "global" {
		t.Fatal(s)
	}
	if _, err := e.Secret(context.Background(), "t", "../etc"); err == nil {
		t.Fatal("unsafe ref")
	}
	if err := writeFile(dir+"/npm", "npm-token\n"); err != nil {
		t.Fatal(err)
	}
	ch := ChainSecrets{e, DirSecrets{Dir: dir}}
	if s, _ := ch.Secret(context.Background(), "t", "npm"); s != "npm-token" {
		t.Fatal(s)
	}
	if _, err := (DirSecrets{Dir: dir}).Secret(context.Background(), "t", "..npm"); err == nil {
		t.Fatal("dot ref")
	}
}

func writeFile(p, s string) error { return os.WriteFile(p, []byte(s), 0o600) }
