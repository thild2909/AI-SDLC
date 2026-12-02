//go:build integration

package egressproxy

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

// Against a running msn-guard (MSN_GUARD_GRPC_ADDR, default localhost:50091): the proxy's decisions are the guard's.
func TestGuardClientAgainstRealGuard(t *testing.T) {
	addr := os.Getenv("MSN_GUARD_GRPC_ADDR")
	if addr == "" {
		addr = "localhost:50091"
	}
	conn, err := grpc.NewClient(addr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	g := GuardClient{C: guardv1.NewGuardServiceClient(conn)}
	ctx := context.Background()
	rules := []string{"GET api.github.com/repos/acme/**"}
	v, err := g.CheckEgress(ctx, rules, "GET", "https://api.github.com/repos/acme/x", []string{"140.82.112.6"})
	if err != nil {
		t.Skipf("guard not reachable at %s: %v", addr, err)
	}
	if !v.Allowed {
		t.Fatalf("allowed request denied: %+v", v)
	}
	for _, tc := range []struct {
		m, u string
		ips  []string
	}{
		{"POST", "https://api.github.com/repos/acme/x", []string{"140.82.112.6"}},
		{"GET", "https://api.github.com/repos/other/x", []string{"140.82.112.6"}},
		{"GET", "https://api.github.com/repos/acme/x", []string{"10.0.0.5"}},            // private answer (rebinding)
		{"GET", "https://api.github.com/repos/acme/%2e%2e/x", []string{"140.82.112.6"}}, // smuggling
	} {
		if v, err := g.CheckEgress(ctx, rules, tc.m, tc.u, tc.ips); err != nil || v.Allowed {
			t.Errorf("%s %s %v: %+v %v", tc.m, tc.u, tc.ips, v, err)
		}
	}
	ph := "msn_cred_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH"
	b := []Binding{{Placeholder: ph, HostPattern: "api.github.com", PathPattern: "/repos/acme/**", Methods: []string{"GET"}, SecretRef: "gh",
		TenantID: "t", TaskID: "k", ExpiresAtUnix: time.Now().Add(time.Hour).Unix()}}
	out, err := g.Substitute(ctx, SubstituteInput{Bindings: b, Method: "GET", URL: "https://api.github.com/repos/acme/x",
		Headers: map[string]string{"Authorization": "token " + ph, "X-Msn-Tenant-Id": "t", "X-Msn-Task-Id": "k"}, Secrets: map[string]string{"gh": "s3cr3t"}})
	if err != nil || !out.OK || out.Headers["Authorization"] != "token s3cr3t" {
		t.Fatalf("substitute: %+v %v", out, err)
	}
	out, _ = g.Substitute(ctx, SubstituteInput{Bindings: b, Method: "GET", URL: "https://evil.test/repos/acme/x",
		Headers: map[string]string{"Authorization": "token " + ph}, Secrets: map[string]string{"gh": "s3cr3t"}})
	if out.OK || strings.Contains(out.Reason, "s3cr3t") {
		t.Fatalf("out-of-scope substitution: %+v", out)
	}
}
