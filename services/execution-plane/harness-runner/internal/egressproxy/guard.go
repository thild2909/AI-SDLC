package egressproxy

import (
	"context"
	"time"

	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
)

// Checker decides egress (guard CheckEgress). An error is a deny (fail closed).
type Checker interface {
	CheckEgress(ctx context.Context, rules []string, method, url string, resolvedIPs []string) (Verdict, error)
}

// Verdict of one egress check.
type Verdict struct {
	Allowed     bool
	Reason      string
	MatchedRule string
}

// Substituter swaps credential placeholders (guard SubstituteCredentials). An error is a deny.
type Substituter interface {
	Substitute(ctx context.Context, req SubstituteInput) (SubstituteOutput, error)
}

// Binding is a credential binding with its tenant/task scope.
type Binding struct {
	Placeholder, HostPattern, PathPattern, SecretRef, TenantID, TaskID string
	Methods                                                            []string
	ExpiresAtUnix                                                      int64
}

// SubstituteInput is one substitution request.
type SubstituteInput struct {
	Bindings []Binding
	Method   string
	URL      string
	Headers  map[string]string
	Secrets  map[string]string // secret_ref → secret
	NowUnix  int64
}

// SubstituteOutput: OK with the rewritten headers, or a denial reason (never secret material).
type SubstituteOutput struct {
	OK          bool
	Headers     map[string]string
	Reason      string
	Substituted int
}

// GuardClient implements Checker and Substituter over the Rust guard's gRPC API.
type GuardClient struct {
	C       guardv1.GuardServiceClient
	Timeout time.Duration
}

func (g GuardClient) ctx(ctx context.Context) (context.Context, context.CancelFunc) {
	t := g.Timeout
	if t == 0 {
		t = 5 * time.Second
	}
	return context.WithTimeout(ctx, t)
}

func (g GuardClient) CheckEgress(ctx context.Context, rules []string, method, url string, ips []string) (Verdict, error) {
	ctx, cancel := g.ctx(ctx)
	defer cancel()
	d, err := g.C.CheckEgress(ctx, &guardv1.EgressRequest{Rules: rules, Method: method, Url: url, ResolvedIps: ips})
	if err != nil {
		return Verdict{}, err
	}
	return Verdict{Allowed: d.GetAllowed(), Reason: d.GetReason(), MatchedRule: d.GetMatchedRule()}, nil
}

func (g GuardClient) Substitute(ctx context.Context, in SubstituteInput) (SubstituteOutput, error) {
	ctx, cancel := g.ctx(ctx)
	defer cancel()
	req := &guardv1.SubstituteRequest{Method: in.Method, Url: in.URL, Headers: in.Headers, ResolvedSecrets: in.Secrets, NowUnix: in.NowUnix}
	for _, b := range in.Bindings {
		req.Bindings = append(req.Bindings, &guardv1.CredentialBinding{Placeholder: b.Placeholder, HostPattern: b.HostPattern, PathPattern: b.PathPattern,
			Methods: b.Methods, SecretRef: b.SecretRef, ExpiresAtUnix: b.ExpiresAtUnix, TenantId: b.TenantID, TaskId: b.TaskID})
	}
	r, err := g.C.SubstituteCredentials(ctx, req)
	if err != nil {
		return SubstituteOutput{}, err
	}
	return SubstituteOutput{OK: r.GetOk(), Headers: r.GetHeaders(), Reason: r.GetDeniedReason(), Substituted: int(r.GetSubstituted())}, nil
}
