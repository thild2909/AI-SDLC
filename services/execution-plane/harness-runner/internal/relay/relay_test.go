package relay

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMinterEnvCachesToken(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Header.Get("authorization") != "Bearer svc" || r.URL.Path != "/v1/relay/session-tokens" {
			w.WriteHeader(401)
			return
		}
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		if b["tenant_id"] != "acme" || b["session_id"] != "s1" {
			w.WriteHeader(400)
			return
		}
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"token":"msn_mst.x.y","expires_at":"2999-01-01T00:00:00Z"}`))
	}))
	defer srv.Close()
	m := &Minter{GatewayURL: srv.URL, ServiceToken: "svc", PublicURL: "http://host.docker.internal:4000/"}
	for i := 0; i < 2; i++ {
		env, err := m.Env(context.Background(), "acme", "t1", "s1")
		if err != nil {
			t.Fatal(err)
		}
		if env["ANTHROPIC_AUTH_TOKEN"] != "msn_mst.x.y" || env["ANTHROPIC_BASE_URL"] != "http://host.docker.internal:4000" {
			t.Fatalf("env %v", env)
		}
	}
	if calls != 1 {
		t.Fatalf("token not cached: %d mints", calls)
	}
	if env, _ := (&Minter{}).Env(context.Background(), "a", "b", "c"); env != nil {
		t.Fatal("disabled relay must return no env")
	}
}
