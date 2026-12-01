// Package herr defines the harness error type carrying an msn.common.v1.ErrorCode, with mapping to gRPC status.
package herr

import (
	"errors"
	"fmt"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Code is the short name of an msn.common.v1.ErrorCode (without the ERROR_CODE_ prefix).
type Code string

const (
	Timeout            Code = "TIMEOUT"
	UpstreamTransient  Code = "UPSTREAM_TRANSIENT"
	UpstreamBroken     Code = "UPSTREAM_BROKEN"
	PermissionDenied   Code = "PERMISSION_DENIED"
	PolicyDeny         Code = "POLICY_DENY"
	NeedLogin          Code = "NEED_LOGIN"
	BadInput           Code = "BAD_INPUT"
	NotFound           Code = "NOT_FOUND"
	RateLimited        Code = "RATE_LIMITED"
	PlatformBlocked    Code = "PLATFORM_BLOCKED"
	Busy               Code = "BUSY"
	Conflict           Code = "CONFLICT"
	ConsentRequired    Code = "CONSENT_REQUIRED"
	ApprovalRequired   Code = "APPROVAL_REQUIRED"
	BudgetExhausted    Code = "BUDGET_EXHAUSTED"
	SandboxNotAttested Code = "SANDBOX_NOT_ATTESTED"
	StaleFencingToken  Code = "STALE_FENCING_TOKEN"
	BlockedSpec        Code = "BLOCKED_SPEC"
	Internal           Code = "INTERNAL"
)

// Retryable reports whether the code is in the retryable class (docs/03 §12.3).
func (c Code) Retryable() bool {
	return c == Timeout || c == UpstreamTransient || c == UpstreamBroken
}

// Proto converts to the generated enum (INTERNAL when unknown).
func (c Code) Proto() commonv1.ErrorCode {
	if v, ok := commonv1.ErrorCode_value["ERROR_CODE_"+string(c)]; ok {
		return commonv1.ErrorCode(v)
	}
	return commonv1.ErrorCode_ERROR_CODE_INTERNAL
}

// FromProto converts the generated enum to a Code.
func FromProto(c commonv1.ErrorCode) Code {
	n := c.String()
	if len(n) > len("ERROR_CODE_") {
		return Code(n[len("ERROR_CODE_"):])
	}
	return Internal
}

// Error is a typed harness error.
type Error struct {
	Code    Code
	Message string
	Hint    string
	Cause   error
}

func (e *Error) Error() string {
	if e.Cause != nil {
		return fmt.Sprintf("%s: %s: %v", e.Code, e.Message, e.Cause)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func (e *Error) Unwrap() error { return e.Cause }

// New creates an Error.
func New(code Code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Wrap attaches a code to an underlying error.
func Wrap(code Code, cause error, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...), Cause: cause}
}

// WithHint returns a copy with a hint.
func (e *Error) WithHint(h string) *Error { c := *e; c.Hint = h; return &c }

// CodeOf extracts the code of err (INTERNAL when err is not an *Error; "" when nil).
func CodeOf(err error) Code {
	if err == nil {
		return ""
	}
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return Internal
}

// Is reports whether err carries code.
func Is(err error, code Code) bool { return err != nil && CodeOf(err) == code }

// ToProto converts to msn.common.v1.Error.
func ToProto(err error) *commonv1.Error {
	if err == nil {
		return nil
	}
	c := CodeOf(err)
	out := &commonv1.Error{Code: c.Proto(), Message: err.Error(), Retryable: c.Retryable()}
	var e *Error
	if errors.As(err, &e) {
		out.Message = e.Message
		out.Hint = e.Hint
	}
	return out
}

// GRPC maps a harness error to a gRPC status error (the ErrorCode name is kept in the message prefix).
func GRPC(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := status.FromError(err); ok {
		var e *Error
		if !errors.As(err, &e) {
			return err
		}
	}
	c := CodeOf(err)
	var gc codes.Code
	switch c {
	case BadInput, BlockedSpec:
		gc = codes.InvalidArgument
	case NotFound:
		gc = codes.NotFound
	case StaleFencingToken, Conflict:
		gc = codes.Aborted
	case Busy:
		gc = codes.FailedPrecondition
	case PolicyDeny, PermissionDenied, PlatformBlocked, SandboxNotAttested:
		gc = codes.PermissionDenied
	case UpstreamTransient, Timeout:
		gc = codes.Unavailable
	case RateLimited, BudgetExhausted:
		gc = codes.ResourceExhausted
	case ApprovalRequired, ConsentRequired:
		gc = codes.FailedPrecondition
	default:
		gc = codes.Internal
	}
	msg := err.Error()
	var e *Error
	if errors.As(err, &e) {
		msg = string(e.Code) + ": " + e.Message
	}
	return status.Error(gc, msg)
}
