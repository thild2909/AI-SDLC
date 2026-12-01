package herr

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// The retryable class matches the orchestrator's activity classification: transient, rate limited and busy are
// retried (with backoff); permission / policy denials never are.
func TestRetryableClass(t *testing.T) {
	for _, c := range []Code{Timeout, UpstreamTransient, UpstreamBroken, RateLimited, Busy} {
		if !c.Retryable() || c.NeverRetry() {
			t.Fatalf("%s must be retryable", c)
		}
		if c.RetryBackoff(1) <= 0 {
			t.Fatalf("%s must back off", c)
		}
	}
	for _, c := range []Code{PermissionDenied, PolicyDeny, NeedLogin, BadInput, ConsentRequired, ApprovalRequired, SandboxNotAttested, StaleFencingToken, BudgetExhausted, BlockedSpec} {
		if c.Retryable() || !c.NeverRetry() {
			t.Fatalf("%s must never be retried", c)
		}
		if c.RetryBackoff(3) != 0 {
			t.Fatalf("%s has no backoff", c)
		}
	}
	for _, c := range []Code{NotFound, Conflict, PlatformBlocked, Internal} {
		if c.Retryable() {
			t.Fatalf("%s is not in the retryable class", c)
		}
	}
}

func TestRetryBackoffExponentialCapped(t *testing.T) {
	if got := RateLimited.RetryBackoff(1); got != 2*time.Second {
		t.Fatalf("rate limited base: %v", got)
	}
	if got := RateLimited.RetryBackoff(3); got != 8*time.Second {
		t.Fatalf("rate limited attempt 3: %v", got)
	}
	if RateLimited.RetryBackoff(1) <= Busy.RetryBackoff(1) || Busy.RetryBackoff(1) <= Timeout.RetryBackoff(1) {
		t.Fatal("rate limiting backs off hardest, then busy, then transient")
	}
	if got := Busy.RetryBackoff(50); got != time.Minute {
		t.Fatalf("cap: %v", got)
	}
	if got := Timeout.RetryBackoff(0); got != 500*time.Millisecond {
		t.Fatalf("attempt < 1 treated as 1: %v", got)
	}
}

func TestToProtoAndGRPCCarryRetryable(t *testing.T) {
	for _, tc := range []struct {
		code      Code
		retryable bool
	}{{RateLimited, true}, {Busy, true}, {PolicyDeny, false}, {PermissionDenied, false}} {
		err := New(tc.code, "x")
		if p := ToProto(err); p.GetRetryable() != tc.retryable || p.GetCode() != tc.code.Proto() {
			t.Fatalf("%s: %+v", tc.code, p)
		}
		st, _ := status.FromError(GRPC(err))
		var found *commonv1.Error
		for _, d := range st.Details() {
			if e, ok := d.(*commonv1.Error); ok {
				found = e
			}
		}
		if found == nil || found.GetCode() != tc.code.Proto() || found.GetRetryable() != tc.retryable {
			t.Fatalf("%s: status details %+v", tc.code, st.Details())
		}
	}
	st, _ := status.FromError(GRPC(New(PolicyDeny, "no")))
	if st.Code() != codes.PermissionDenied || st.Message() != "POLICY_DENY: no" {
		t.Fatalf("transport mapping unchanged: %v %q", st.Code(), st.Message())
	}
}
