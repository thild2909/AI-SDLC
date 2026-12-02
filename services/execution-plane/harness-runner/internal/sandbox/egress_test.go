package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

type fakeRegistrar struct {
	mu    sync.Mutex
	regs  map[string]EgressRegistration
	unreg []string
	fail  error
}

func (f *fakeRegistrar) Register(_ context.Context, r EgressRegistration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return f.fail
	}
	if f.regs == nil {
		f.regs = map[string]EgressRegistration{}
	}
	f.regs[r.SandboxID] = r
	return nil
}

func (f *fakeRegistrar) Unregister(_ context.Context, id string) (*EgressSummary, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.unreg = append(f.unreg, id)
	return &EgressSummary{Allowed: 3, Denied: 1}, nil
}

var placeholderRe = regexp.MustCompile(`^msn_cred_[A-Za-z0-9]{32}$`)

func TestManagerRegistersEgressPerSandbox(t *testing.T) {
	d := NewFakeDriver()
	reg := &fakeRegistrar{}
	m, _ := newMgr(d, func(o *ManagerOptions) { o.Egress = reg })
	s := spec()
	s.ProxyURL = "http://egress-proxy:3128"
	s.Credentials = []CredentialGrant{{Env: "GITHUB_TOKEN", HostPattern: "api.github.com", PathPattern: "/repos/acme/**", Methods: []string{"GET"}, SecretRef: "github-acme"}}
	box, err := m.Create(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	r, ok := reg.regs[box.SandboxID]
	if !ok || !box.EgressEnforced {
		t.Fatal("sandbox not registered with the egress proxy")
	}
	if r.TenantID != "t_acme" || r.TaskID != "t_101" || r.ProfileID != DevBuild || r.Rules[0] != "GET,POST api.github.com/repos/acme/**" || len(r.Token) < 32 {
		t.Fatalf("registration %+v", r)
	}
	// the sandbox gets a per-sandbox proxy credential and only a placeholder for the secret
	cr := d.Created[0]
	u, err := url.Parse(cr.ProxyURL)
	if err != nil || u.User.Username() != box.SandboxID {
		t.Fatalf("proxy url %q", cr.ProxyURL)
	}
	if pw, _ := u.User.Password(); pw != r.Token {
		t.Fatal("proxy credential mismatch")
	}
	ph := cr.HarnessEnv["GITHUB_TOKEN"]
	if !placeholderRe.MatchString(ph) || len(r.Credentials) != 1 || r.Credentials[0].Placeholder != ph || r.Credentials[0].SecretRef != "github-acme" {
		t.Fatalf("placeholder %q bindings %+v", ph, r.Credentials)
	}
	if r.Credentials[0].ExpiresAtUnix != r.ExpiresAt.Unix() {
		t.Fatal("binding must expire with the sandbox")
	}
	if err := m.Destroy(context.Background(), box.SandboxID); err != nil {
		t.Fatal(err)
	}
	got, _ := m.Get(box.SandboxID)
	if len(reg.unreg) != 1 || got.EgressSummary == nil || got.EgressSummary.Denied != 1 {
		t.Fatal("not unregistered on destroy")
	}
}

func TestManagerEgressFailsClosed(t *testing.T) {
	d := NewFakeDriver()
	m, _ := newMgr(d, func(o *ManagerOptions) { o.Egress = &fakeRegistrar{fail: errors.New("proxy down")} })
	s := spec()
	s.ProxyURL = "http://egress-proxy:3128"
	if _, err := m.Create(context.Background(), s); !herr.Is(err, herr.SandboxNotAttested) || len(d.Created) != 0 {
		t.Fatalf("registration failure must refuse the sandbox: %v", err)
	}
	// credential grants without the per-sandbox proxy are refused (the secret could not be kept out)
	m2, _ := newMgr(d)
	s.Credentials = []CredentialGrant{{Env: "GITHUB_TOKEN", HostPattern: "api.github.com", SecretRef: "gh"}}
	if _, err := m2.Create(context.Background(), s); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatalf("grants without proxy: %v", err)
	}
	// invalid grant
	m3, _ := newMgr(d, func(o *ManagerOptions) { o.Egress = &fakeRegistrar{} })
	s.Credentials = []CredentialGrant{{Env: "lower", HostPattern: "api.github.com", SecretRef: "gh"}}
	if _, err := m3.Create(context.Background(), s); !herr.Is(err, herr.BadInput) {
		t.Fatalf("bad grant: %v", err)
	}
	// network=none profile: nothing registered, proxy URL untouched
	reg := &fakeRegistrar{}
	m4, _ := newMgr(d, func(o *ManagerOptions) { o.Egress = reg })
	s = spec()
	if _, err := m4.Create(context.Background(), s); err != nil || len(reg.regs) != 0 {
		t.Fatalf("no proxy url: %v %v", err, reg.regs)
	}
}

func TestDockerEgressCAAndHarnessEnv(t *testing.T) {
	req := DriverCreateRequest{SandboxID: "sbx_1", TenantID: "t", TaskID: "k", Profile: Profiles[DevBuild], Image: testImage,
		Env: map[string]string{"LANG": "C"}, HarnessEnv: map[string]string{"GITHUB_TOKEN": "msn_cred_" + strings.Repeat("a", 32)},
		ProxyURL: "http://sbx_1:tok@egress-proxy:3128"}
	cfg, hc, err := BuildContainerConfig(req, DockerOptions{ProxyNetwork: "msn-sandbox", EgressCAFile: "/srv/msn/egress-ca.pem"})
	if err != nil {
		t.Fatal(err)
	}
	env := strings.Join(cfg.Env, "\n")
	for _, want := range []string{"SSL_CERT_FILE=" + EgressCAPath, "NODE_EXTRA_CA_CERTS=" + EgressCAPath, "GITHUB_TOKEN=msn_cred_", "HTTPS_PROXY=http://sbx_1:tok@egress-proxy:3128"} {
		if !strings.Contains(env, want) {
			t.Errorf("env lacks %s", want)
		}
	}
	var ca bool
	for _, mnt := range hc.Mounts {
		ca = ca || (mnt.Target == EgressCAPath && mnt.ReadOnly && mnt.Source == "/srv/msn/egress-ca.pem")
	}
	if !ca {
		t.Fatal("egress CA not mounted read-only")
	}
	// no proxy ⇒ no CA, network none
	req.ProxyURL = ""
	cfg, hc, _ = BuildContainerConfig(req, DockerOptions{ProxyNetwork: "msn-sandbox", EgressCAFile: "/srv/msn/egress-ca.pem"})
	if !cfg.NetworkDisabled || len(hc.Mounts) != 0 || strings.Contains(strings.Join(cfg.Env, ","), "SSL_CERT_FILE") {
		t.Fatal("CA leaked into a network-less sandbox")
	}
}

func TestHTTPEgressRegistrar(t *testing.T) {
	var got EgressRegistration
	var auth, deleted string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		switch r.Method {
		case http.MethodPut:
			_ = json.NewDecoder(r.Body).Decode(&got)
			w.WriteHeader(http.StatusNoContent)
		case http.MethodDelete:
			deleted = strings.TrimPrefix(r.URL.Path, "/v1/sandboxes/")
			_ = json.NewEncoder(w).Encode(EgressSummary{Allowed: 2})
		}
	}))
	defer srv.Close()
	h := &HTTPEgressRegistrar{BaseURL: srv.URL, Token: "admin"}
	if err := h.Register(context.Background(), EgressRegistration{SandboxID: "sbx_1", Token: "t", Rules: []string{"GET x.com/**"}}); err != nil {
		t.Fatal(err)
	}
	if got.SandboxID != "sbx_1" || auth != "Bearer admin" {
		t.Fatal(got, auth)
	}
	s, err := h.Unregister(context.Background(), "sbx_1")
	if err != nil || deleted != "sbx_1" || s.Allowed != 2 {
		t.Fatal(err, deleted, s)
	}
}
