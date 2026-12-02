package egressproxy

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// Options configure the proxy.
type Options struct {
	Registry *Registry
	Checker  Checker
	Subst    Substituter
	Secrets  SecretProvider
	// CA enables TLS interception of CONNECT (method/path/credential enforcement inside HTTPS). nil ⇒ CONNECT is
	// refused unless OpaqueTunnels.
	CA *CA
	// OpaqueTunnels (dev fallback without a CA): CONNECT admitted only for hosts a rule allows on every path (`/**`);
	// method and path are not visible and credentials cannot be substituted.
	OpaqueTunnels bool
	// InfraHosts are harness-owned endpoints every registered sandbox may reach (model relay, hook endpoint), as
	// "host:port". They bypass rule matching and the public-address DNS check (they are usually private), never
	// authentication; no credential substitution happens for them.
	InfraHosts []string
	// Resolve looks up a host (default net.DefaultResolver). Dial dials a vetted address (default net.Dialer).
	Resolve func(ctx context.Context, host string) ([]string, error)
	Dial    func(ctx context.Context, network, addr string) (net.Conn, error)
	// UpstreamRoots verifies upstream TLS (nil ⇒ system roots).
	UpstreamRoots *x509.CertPool
	Log           *slog.Logger
	Metrics       *Metrics
	Now           func() time.Time
	// UpstreamTimeout bounds one upstream round trip's headers (default 60s).
	UpstreamTimeout time.Duration
}

// Proxy is the forward proxy http.Handler.
type Proxy struct {
	o     Options
	infra map[string]bool
	tr    *http.Transport
}

type pinKey struct{}

// New creates the proxy.
func New(o Options) (*Proxy, error) {
	if o.Registry == nil || o.Checker == nil {
		return nil, errors.New("egress proxy needs a registry and a checker")
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Log == nil {
		o.Log = slog.New(slog.NewJSONHandler(io.Discard, nil))
	}
	if o.Resolve == nil {
		o.Resolve = func(ctx context.Context, host string) ([]string, error) {
			return net.DefaultResolver.LookupHost(ctx, host)
		}
	}
	if o.Dial == nil {
		d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		o.Dial = d.DialContext
	}
	if o.UpstreamTimeout == 0 {
		o.UpstreamTimeout = 60 * time.Second
	}
	p := &Proxy{o: o, infra: map[string]bool{}}
	for _, h := range o.InfraHosts {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			p.infra[h] = true
		}
	}
	p.tr = &http.Transport{
		Proxy: nil, // never chain to another proxy from the environment
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if pin, ok := ctx.Value(pinKey{}).(string); ok && pin != "" {
				return p.o.Dial(ctx, network, pin)
			}
			return p.o.Dial(ctx, network, addr)
		},
		TLSClientConfig:       &tls.Config{RootCAs: o.UpstreamRoots, MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          256,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: o.UpstreamTimeout,
		DisableCompression:    true, // never decompress (and never ask for compression) behind the sandbox's back
	}
	return p, nil
}

// Close releases idle upstream connections.
func (p *Proxy) Close() { p.tr.CloseIdleConnections() }

// hop-by-hop and proxy headers are never forwarded.
var hopHeaders = []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer",
	"Transfer-Encoding", "Upgrade", "X-Msn-Tenant-Id", "X-Msn-Task-Id"}

func stripHop(h http.Header) {
	for _, f := range h["Connection"] {
		for _, x := range strings.Split(f, ",") {
			if x = strings.TrimSpace(x); x != "" {
				h.Del(x)
			}
		}
	}
	for _, x := range hopHeaders {
		h.Del(x)
	}
}

// sandboxFrom authenticates Proxy-Authorization: Basic base64(sandbox_id:token).
func (p *Proxy) sandboxFrom(r *http.Request) (sandbox.EgressRegistration, bool) {
	v := r.Header.Get("Proxy-Authorization")
	scheme, b64, ok := strings.Cut(v, " ")
	if !ok || !strings.EqualFold(scheme, "basic") {
		return sandbox.EgressRegistration{}, false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return sandbox.EgressRegistration{}, false
	}
	id, tok, ok := strings.Cut(string(raw), ":")
	if !ok {
		return sandbox.EgressRegistration{}, false
	}
	return p.o.Registry.Authenticate(id, tok)
}

// ServeHTTP handles absolute-form HTTP requests and CONNECT.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	sb, ok := p.sandboxFrom(r)
	if !ok {
		p.o.Metrics.decision("", "auth", false)
		p.o.Log.Warn("egress denied: unauthenticated", "remote", r.RemoteAddr, "method", r.Method)
		w.Header().Set("Proxy-Authenticate", `Basic realm="msn-egress"`)
		http.Error(w, "egress proxy: sandbox credential required", http.StatusProxyAuthRequired)
		return
	}
	if r.Method == http.MethodConnect {
		p.handleConnect(w, r, sb)
		return
	}
	if !r.URL.IsAbs() || r.URL.Scheme != "http" {
		p.deny(w, sb, r.Method, r.Host, r.URL.Path, "http", "only absolute http:// URLs (or CONNECT for https)", http.StatusBadRequest)
		return
	}
	p.forward(w, r, sb, "http", r.URL.Host, "http")
}

func splitAuthority(authority, scheme string) (host, port string, err error) {
	if h, pt, e := net.SplitHostPort(authority); e == nil {
		host, port = h, pt
	} else {
		host = authority
		port = "80"
		if scheme == "https" {
			port = "443"
		}
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if n, e := strconv.Atoi(port); e != nil || n < 1 || n > 65535 || host == "" {
		return "", "", errors.New("invalid authority")
	}
	return host, port, nil
}

func (p *Proxy) isInfra(host, port string) bool { return p.infra[net.JoinHostPort(host, port)] }

// vet resolves host and asks the guard; returns the address to dial.
func (p *Proxy) vet(ctx context.Context, sb sandbox.EgressRegistration, method, rawURL, host, port string) (string, Verdict, error) {
	var ips []string
	if ip := net.ParseIP(strings.Trim(host, "[]")); ip != nil {
		ips = []string{ip.String()}
	} else {
		rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		res, err := p.o.Resolve(rctx, host)
		cancel()
		if err != nil || len(res) == 0 {
			return "", Verdict{Reason: "DNS resolution failed for " + host}, nil
		}
		ips = res
	}
	v, err := p.o.Checker.CheckEgress(ctx, sb.Rules, method, rawURL, ips)
	if err != nil {
		return "", Verdict{}, err
	}
	if !v.Allowed {
		return "", v, nil
	}
	// guard validated every answered address (public, pinned): dial the first, never re-resolve
	return net.JoinHostPort(ips[0], port), v, nil
}

// forward enforces and forwards one HTTP request (plain http, or decrypted https from an intercepted CONNECT).
func (p *Proxy) forward(w http.ResponseWriter, r *http.Request, sb sandbox.EgressRegistration, scheme, authority, mode string) {
	host, port, err := splitAuthority(authority, scheme)
	if err != nil {
		p.deny(w, sb, r.Method, authority, r.URL.Path, mode, "invalid destination", http.StatusBadRequest)
		return
	}
	hostport := host
	if (scheme == "http" && port != "80") || (scheme == "https" && port != "443") {
		hostport = net.JoinHostPort(host, port)
	}
	target := scheme + "://" + hostport + r.URL.EscapedPath()
	if target == scheme+"://"+hostport {
		target += "/"
	}
	full := target
	if r.URL.RawQuery != "" {
		full += "?" + r.URL.RawQuery
	}
	path := r.URL.Path
	if strings.Contains(strings.ToLower(full), "msn_cred_") {
		p.deny(w, sb, r.Method, host, path, mode, "credential placeholder in URL is not allowed", http.StatusForbidden)
		return
	}
	ctx := r.Context()
	dialAddr, verdict := "", Verdict{Allowed: true, Reason: "harness infrastructure endpoint"}
	infra := p.isInfra(host, port)
	if infra {
		mode = "infra"
	} else {
		var verr error
		dialAddr, verdict, verr = p.vet(ctx, sb, r.Method, target, host, port)
		if verr != nil {
			p.o.Log.Error("guard unavailable: denying egress", "err", verr)
			p.deny(w, sb, r.Method, host, path, mode, "egress decision unavailable (guard unreachable): denied", http.StatusServiceUnavailable)
			return
		}
		if !verdict.Allowed {
			p.deny(w, sb, r.Method, host, path, mode, verdict.Reason, http.StatusForbidden)
			return
		}
	}

	out := r.Clone(ctx)
	out.RequestURI = ""
	out.URL = &url.URL{Scheme: scheme, Host: hostport, Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery}
	out.Host = hostport
	stripHop(out.Header)
	if r.ContentLength == 0 {
		out.Body = nil
	}

	// credential substitution (placeholders only; guard decides scope)
	secrets, n, reason := p.substitute(ctx, sb, out, target, infra)
	if reason != "" {
		p.deny(w, sb, r.Method, host, path, mode, reason, http.StatusForbidden)
		return
	}
	if len(secrets) > 0 {
		out.Header.Set("Accept-Encoding", "identity") // a compressed echo could not be scrubbed
	}
	if dialAddr != "" {
		out = out.WithContext(context.WithValue(ctx, pinKey{}, dialAddr))
	}
	resp, err := p.tr.RoundTrip(out)
	if err != nil {
		p.record(sb, r.Method, host, path, mode, verdict, true, n)
		p.o.Log.Warn("egress upstream failed", "sandbox", sb.SandboxID, "host", host, "err", scrubString(err.Error(), secrets))
		http.Error(w, "egress proxy: upstream unreachable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	if len(secrets) > 0 {
		if ce := strings.ToLower(resp.Header.Get("Content-Encoding")); ce != "" && ce != "identity" {
			p.record(sb, r.Method, host, path, mode, Verdict{Reason: "compressed response to a credentialed request cannot be scrubbed"}, false, n)
			http.Error(w, "egress proxy: compressed response to a credentialed request refused", http.StatusBadGateway)
			return
		}
	}
	p.record(sb, r.Method, host, path, mode, verdict, true, n)
	stripHop(resp.Header)
	for k, vs := range resp.Header {
		for _, v := range vs {
			w.Header().Add(k, scrubString(v, secrets))
		}
	}
	var body io.Writer = w
	var sw *scrubWriter
	if len(secrets) > 0 {
		w.Header().Del("Content-Length")
		sw = newScrubWriter(w, secrets)
		body = sw
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(flushWriter{body, w}, resp.Body)
	if sw != nil {
		_ = sw.Close()
	}
}

type flushWriter struct {
	w io.Writer
	f http.ResponseWriter
}

func (f flushWriter) Write(p []byte) (int, error) {
	n, err := f.w.Write(p)
	if fl, ok := f.f.(http.Flusher); ok {
		fl.Flush()
	}
	return n, err
}

// substitute rewrites placeholder auth headers; returns the secrets used (for scrubbing), the count, or a denial.
func (p *Proxy) substitute(ctx context.Context, sb sandbox.EgressRegistration, out *http.Request, target string, infra bool) ([]string, int, string) {
	mentions := false
	for _, vs := range out.Header {
		for _, v := range vs {
			if strings.Contains(strings.ToLower(v), "msn_cred_") || basicMentions(v) {
				mentions = true
			}
		}
	}
	if !mentions {
		return nil, 0, ""
	}
	if infra {
		return nil, 0, "credential placeholders are not substituted for harness infrastructure endpoints"
	}
	if p.o.Subst == nil || p.o.Secrets == nil || len(sb.Credentials) == 0 {
		return nil, 0, "credential placeholder present but no credential binding for this sandbox"
	}
	headers := map[string]string{}
	for k, vs := range out.Header {
		if len(vs) != 1 {
			for _, v := range vs {
				if strings.Contains(strings.ToLower(v), "msn_cred_") || basicMentions(v) {
					return nil, 0, "credential placeholder in a repeated header " + k
				}
			}
			continue // multi-valued headers without placeholders pass unchanged
		}
		headers[k] = vs[0]
	}
	headers["X-Msn-Tenant-Id"], headers["X-Msn-Task-Id"] = sb.TenantID, sb.TaskID
	// resolve only the secrets whose placeholder is actually present
	joined := strings.Builder{}
	for _, v := range headers {
		joined.WriteString(v)
		joined.WriteByte('\n')
		if d := basicDecoded(v); d != "" {
			joined.WriteString(d)
			joined.WriteByte('\n')
		}
	}
	all := joined.String()
	in := SubstituteInput{Method: out.Method, URL: target, Headers: headers, Secrets: map[string]string{}, NowUnix: p.o.Now().Unix()}
	var used []string
	for _, b := range sb.Credentials {
		in.Bindings = append(in.Bindings, Binding{Placeholder: b.Placeholder, HostPattern: b.HostPattern, PathPattern: b.PathPattern, Methods: b.Methods,
			SecretRef: b.SecretRef, ExpiresAtUnix: b.ExpiresAtUnix, TenantID: sb.TenantID, TaskID: sb.TaskID})
		if !strings.Contains(all, b.Placeholder) {
			continue
		}
		if _, done := in.Secrets[b.SecretRef]; done {
			continue
		}
		s, err := p.o.Secrets.Secret(ctx, sb.TenantID, b.SecretRef)
		if err != nil || s == "" {
			return nil, 0, "secret for credential binding is unavailable"
		}
		in.Secrets[b.SecretRef] = s
		used = append(used, s)
	}
	res, err := p.o.Subst.Substitute(ctx, in)
	if err != nil {
		p.o.Log.Error("guard unavailable: denying credentialed egress", "err", err)
		return nil, 0, "credential substitution unavailable (guard unreachable): denied"
	}
	if !res.OK {
		return nil, 0, scrubString(res.Reason, used)
	}
	for k := range headers {
		out.Header.Del(k)
	}
	for k, v := range res.Headers {
		if strings.EqualFold(k, "X-Msn-Tenant-Id") || strings.EqualFold(k, "X-Msn-Task-Id") {
			continue
		}
		out.Header.Set(k, v)
	}
	// secrets as they may be echoed: raw, and inside Basic credentials
	var scrub []string
	for _, s := range used {
		scrub = append(scrub, s)
	}
	for _, k := range []string{"Authorization", "Proxy-Authorization", "X-Api-Key"} {
		if v := out.Header.Get(k); v != "" && headers[http.CanonicalHeaderKey(k)] != v {
			if _, b64, ok := strings.Cut(v, " "); ok && strings.HasPrefix(strings.ToLower(v), "basic ") {
				scrub = append(scrub, strings.TrimSpace(b64))
			}
		}
	}
	return scrub, res.Substituted, ""
}

func basicDecoded(v string) string {
	scheme, b64, ok := strings.Cut(strings.TrimSpace(v), " ")
	if !ok || !strings.EqualFold(scheme, "basic") {
		return ""
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return ""
	}
	return string(raw)
}

func basicMentions(v string) bool {
	return strings.Contains(strings.ToLower(basicDecoded(v)), "msn_cred_")
}

func (p *Proxy) record(sb sandbox.EgressRegistration, method, host, path, mode string, v Verdict, allowed bool, substituted int) {
	if len(path) > 512 {
		path = path[:512] + "…"
	}
	d := sandbox.EgressDecision{At: p.o.Now().UTC(), Method: method, Host: host, Path: path, Allowed: allowed, Reason: v.Reason, MatchedRule: v.MatchedRule}
	p.o.Registry.Record(sb.SandboxID, d, substituted)
	p.o.Metrics.decision(string(sb.ProfileID), mode, allowed)
	if substituted > 0 {
		p.o.Metrics.substituted(string(sb.ProfileID), substituted)
	}
	lvl := slog.LevelInfo
	msg := "egress allowed"
	if !allowed {
		lvl, msg = slog.LevelWarn, "egress denied"
	}
	p.o.Log.Log(context.Background(), lvl, msg, "sandbox", sb.SandboxID, "tenant", sb.TenantID, "task", sb.TaskID, "profile", string(sb.ProfileID),
		"mode", mode, "method", method, "host", host, "path", path, "reason", v.Reason, "rule", v.MatchedRule, "credentials_substituted", substituted)
}

func (p *Proxy) deny(w http.ResponseWriter, sb sandbox.EgressRegistration, method, host, path, mode, reason string, status int) {
	p.record(sb, method, host, path, mode, Verdict{Reason: reason}, false, 0)
	w.Header().Set("X-Msn-Egress-Denied", "1")
	http.Error(w, "egress denied by MSN sandbox policy: "+reason, status)
}

// ---------------------------------------------------------------- CONNECT

func (p *Proxy) handleConnect(w http.ResponseWriter, r *http.Request, sb sandbox.EgressRegistration) {
	authority := r.RequestURI
	if authority == "" {
		authority = r.Host
	}
	host, port, err := splitAuthority(authority, "https")
	if err != nil || !strings.Contains(authority, ":") {
		p.deny(w, sb, "CONNECT", authority, "", "connect", "CONNECT needs host:port", http.StatusBadRequest)
		return
	}
	switch {
	case p.isInfra(host, port):
		conn, err := p.o.Dial(r.Context(), "tcp", net.JoinHostPort(host, port))
		if err != nil {
			http.Error(w, "egress proxy: upstream unreachable", http.StatusBadGateway)
			return
		}
		p.record(sb, "CONNECT", host, "", "infra", Verdict{Reason: "harness infrastructure endpoint"}, true, 0)
		p.tunnel(w, conn)
	case p.o.CA != nil:
		p.intercept(w, r, sb, host, port)
	case p.o.OpaqueTunnels:
		p.opaque(w, r, sb, host, port)
	default:
		p.deny(w, sb, "CONNECT", host, "", "connect", "TLS interception is not configured and opaque tunnels are disabled", http.StatusForbidden)
	}
}

func hijack(w http.ResponseWriter) (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("hijacking not supported")
	}
	return hj.Hijack()
}

func (p *Proxy) tunnel(w http.ResponseWriter, upstream net.Conn) {
	client, rw, err := hijack(w)
	if err != nil {
		upstream.Close()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	_, _ = client.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if n := rw.Reader.Buffered(); n > 0 {
			b, _ := rw.Reader.Peek(n)
			_, _ = upstream.Write(b)
		}
		_, _ = io.Copy(upstream, client)
		if c, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = c.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(client, upstream)
		if c, ok := client.(interface{ CloseWrite() error }); ok {
			_ = c.CloseWrite()
		}
	}()
	wg.Wait()
	client.Close()
	upstream.Close()
}

// opaque: tunnel only if a rule allows the whole host; DNS still vetted by the guard.
func (p *Proxy) opaque(w http.ResponseWriter, r *http.Request, sb sandbox.EgressRegistration, host, port string) {
	method, ok := wholeHostMethod(sb.Rules, host, port)
	if !ok {
		p.deny(w, sb, "CONNECT", host, "", "tunnel", "no rule allows every path on "+host+" (needed for an opaque tunnel)", http.StatusForbidden)
		return
	}
	hp := host
	if port != "443" {
		hp = net.JoinHostPort(host, port)
	}
	addr, v, err := p.vet(r.Context(), sb, method, "https://"+hp+"/", host, port)
	if err != nil {
		p.deny(w, sb, "CONNECT", host, "", "tunnel", "egress decision unavailable (guard unreachable): denied", http.StatusServiceUnavailable)
		return
	}
	if !v.Allowed {
		p.deny(w, sb, "CONNECT", host, "", "tunnel", v.Reason, http.StatusForbidden)
		return
	}
	conn, err := p.o.Dial(r.Context(), "tcp", addr)
	if err != nil {
		http.Error(w, "egress proxy: upstream unreachable", http.StatusBadGateway)
		return
	}
	p.record(sb, "CONNECT", host, "/**", "tunnel", v, true, 0)
	p.tunnel(w, conn)
}

// wholeHostMethod finds a rule "<methods> <host>[:port][/**]" for host and returns one of its methods.
func wholeHostMethod(rules []string, host, port string) (string, bool) {
	for _, r := range rules {
		f := strings.Fields(r)
		if len(f) != 2 {
			continue
		}
		hp, path, _ := strings.Cut(f[1], "/")
		if path != "" && path != "**" {
			continue
		}
		rh, rp, err := net.SplitHostPort(hp)
		if err != nil {
			rh, rp = hp, "443"
		}
		rh = strings.ToLower(rh)
		if rp != port {
			continue
		}
		match := rh == host || (strings.HasPrefix(rh, "*.") && strings.HasSuffix(host, rh[1:]) && !strings.Contains(strings.TrimSuffix(host, rh[1:]), "."))
		if !match {
			continue
		}
		m := strings.Split(f[0], ",")[0]
		if m == "*" {
			m = "GET"
		}
		return strings.ToUpper(m), true
	}
	return "", false
}

// intercept terminates TLS with a minted leaf and enforces every request inside the tunnel.
func (p *Proxy) intercept(w http.ResponseWriter, r *http.Request, sb sandbox.EgressRegistration, host, port string) {
	leaf, err := p.o.CA.Leaf(host)
	if err != nil {
		http.Error(w, "egress proxy: certificate", http.StatusInternalServerError)
		return
	}
	client, rw, err := hijack(w)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	_, _ = client.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	var raw net.Conn = client
	if n := rw.Reader.Buffered(); n > 0 {
		b, _ := rw.Reader.Peek(n)
		raw = &prefixConn{Conn: client, prefix: append([]byte(nil), b...)}
	}
	tc := tls.Server(raw, &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"},
		GetCertificate: func(h *tls.ClientHelloInfo) (*tls.Certificate, error) {
			if h.ServerName != "" && !strings.EqualFold(strings.TrimSuffix(h.ServerName, "."), host) {
				return nil, errors.New("SNI does not match the CONNECT host")
			}
			return leaf, nil
		}})
	authority := net.JoinHostPort(host, port)
	inner := http.HandlerFunc(func(iw http.ResponseWriter, ir *http.Request) {
		if h, _, err := splitAuthority(ir.Host, "https"); err != nil || h != host {
			p.deny(iw, sb, ir.Method, ir.Host, ir.URL.Path, "mitm", "Host header does not match the CONNECT host", http.StatusMisdirectedRequest)
			return
		}
		p.forward(iw, ir, sb, "https", authority, "mitm")
	})
	srv := &http.Server{Handler: inner, ReadHeaderTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second,
		ErrorLog: slog.NewLogLogger(p.o.Log.Handler(), slog.LevelDebug)}
	l := newOneConnListener(tc)
	_ = srv.Serve(l)
	<-l.closed
}

// prefixConn replays bytes the HTTP server buffered before the hijack.
type prefixConn struct {
	net.Conn
	prefix []byte
}

func (c *prefixConn) Read(b []byte) (int, error) {
	if len(c.prefix) > 0 {
		n := copy(b, c.prefix)
		c.prefix = c.prefix[n:]
		return n, nil
	}
	return c.Conn.Read(b)
}

// oneConnListener serves exactly one connection, then reports closed once that connection is closed.
type oneConnListener struct {
	ch     chan net.Conn
	closed chan struct{}
	once   sync.Once
	addr   net.Addr
}

func newOneConnListener(c net.Conn) *oneConnListener {
	l := &oneConnListener{ch: make(chan net.Conn, 1), closed: make(chan struct{}), addr: c.LocalAddr()}
	l.ch <- &notifyConn{Conn: c, done: func() { l.once.Do(func() { close(l.closed) }) }}
	return l
}

func (l *oneConnListener) Accept() (net.Conn, error) {
	if c, ok := <-l.ch; ok {
		close(l.ch)
		return c, nil
	}
	<-l.closed
	return nil, net.ErrClosed
}

func (l *oneConnListener) Close() error   { return nil }
func (l *oneConnListener) Addr() net.Addr { return l.addr }

type notifyConn struct {
	net.Conn
	done func()
}

func (c *notifyConn) Close() error {
	err := c.Conn.Close()
	c.done()
	return err
}
