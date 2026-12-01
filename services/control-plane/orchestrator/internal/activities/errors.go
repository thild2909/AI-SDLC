package activities

import (
	"context"
	"errors"
	"fmt"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"go.temporal.io/sdk/temporal"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Error classification (docs/03 §12.3, common.proto ErrorCode). Every activity error is mapped to a Temporal
// ApplicationError whose Type is the ErrorCode name, so retry policies and workflow code branch on stable names.
//
//   - retryable:     TIMEOUT, UPSTREAM_TRANSIENT, UPSTREAM_BROKEN, RATE_LIMITED, BUSY, INTERNAL (transport/5xx)
//   - non-retryable: PERMISSION_DENIED, POLICY_DENY, NEED_LOGIN, BAD_INPUT, NOT_FOUND, PLATFORM_BLOCKED, CONFLICT,
//     CONSENT_REQUIRED, APPROVAL_REQUIRED, BUDGET_EXHAUSTED, SANDBOX_NOT_ATTESTED, STALE_FENCING_TOKEN, BLOCKED_SPEC
//
// Invariant 4 (docs/00 §4): a permission/policy denial is never retried, even if the callee flags it retryable.

var retryableCodes = map[commonv1.ErrorCode]bool{
	commonv1.ErrorCode_ERROR_CODE_TIMEOUT:            true,
	commonv1.ErrorCode_ERROR_CODE_UPSTREAM_TRANSIENT: true,
	commonv1.ErrorCode_ERROR_CODE_UPSTREAM_BROKEN:    true,
	commonv1.ErrorCode_ERROR_CODE_RATE_LIMITED:       true,
	commonv1.ErrorCode_ERROR_CODE_BUSY:               true,
	commonv1.ErrorCode_ERROR_CODE_INTERNAL:           true,
}

// neverRetry codes ignore the callee's `retryable` hint.
var neverRetry = map[commonv1.ErrorCode]bool{
	commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED:    true,
	commonv1.ErrorCode_ERROR_CODE_POLICY_DENY:          true,
	commonv1.ErrorCode_ERROR_CODE_NEED_LOGIN:           true,
	commonv1.ErrorCode_ERROR_CODE_BAD_INPUT:            true,
	commonv1.ErrorCode_ERROR_CODE_CONSENT_REQUIRED:     true,
	commonv1.ErrorCode_ERROR_CODE_APPROVAL_REQUIRED:    true,
	commonv1.ErrorCode_ERROR_CODE_SANDBOX_NOT_ATTESTED: true,
	commonv1.ErrorCode_ERROR_CODE_STALE_FENCING_TOKEN:  true,
	commonv1.ErrorCode_ERROR_CODE_BUDGET_EXHAUSTED:     true,
	commonv1.ErrorCode_ERROR_CODE_BLOCKED_SPEC:         true,
}

// NonRetryableErrorTypes is the list put in every activity RetryPolicy (belt and braces with the
// ApplicationError non-retryable flag): the codes that are never retried whatever the callee says.
var NonRetryableErrorTypes = func() []string {
	var out []string
	for code := range neverRetry {
		out = append(out, code.String())
	}
	sortStrings(out)
	return out
}()

// IsRetryable reports the classification of a code (callee hint honoured only outside neverRetry).
func IsRetryable(code commonv1.ErrorCode, hint bool) bool {
	if neverRetry[code] {
		return false
	}
	return retryableCodes[code] || hint
}

// CodeFromGRPC maps a gRPC status code to an ErrorCode.
func CodeFromGRPC(c codes.Code) commonv1.ErrorCode {
	switch c {
	case codes.DeadlineExceeded:
		return commonv1.ErrorCode_ERROR_CODE_TIMEOUT
	case codes.Unavailable:
		return commonv1.ErrorCode_ERROR_CODE_UPSTREAM_TRANSIENT
	case codes.ResourceExhausted:
		return commonv1.ErrorCode_ERROR_CODE_RATE_LIMITED
	case codes.Aborted:
		return commonv1.ErrorCode_ERROR_CODE_BUSY
	case codes.PermissionDenied:
		return commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED
	case codes.Unauthenticated:
		return commonv1.ErrorCode_ERROR_CODE_NEED_LOGIN
	case codes.InvalidArgument, codes.OutOfRange:
		return commonv1.ErrorCode_ERROR_CODE_BAD_INPUT
	case codes.NotFound:
		return commonv1.ErrorCode_ERROR_CODE_NOT_FOUND
	case codes.AlreadyExists, codes.FailedPrecondition:
		return commonv1.ErrorCode_ERROR_CODE_CONFLICT
	case codes.Unimplemented:
		return commonv1.ErrorCode_ERROR_CODE_UPSTREAM_BROKEN
	default: // Internal, Unknown, DataLoss, Canceled
		return commonv1.ErrorCode_ERROR_CODE_INTERNAL
	}
}

// AppError builds a classified Temporal ApplicationError.
func AppError(op string, code commonv1.ErrorCode, msg string, hint bool, cause error) error {
	full := fmt.Sprintf("%s: %s: %s", op, code.String(), msg)
	if IsRetryable(code, hint) {
		return temporal.NewApplicationErrorWithCause(full, code.String(), cause)
	}
	return temporal.NewNonRetryableApplicationError(full, code.String(), cause)
}

// Classify converts a gRPC call error into a classified ApplicationError. A msn.common.v1.Error found in the
// status details wins over the transport code.
func Classify(op string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return err // activity cancellation: let Temporal handle it
	}
	var appErr *temporal.ApplicationError
	if errors.As(err, &appErr) {
		return err
	}
	st, ok := status.FromError(err)
	if !ok {
		if errors.Is(err, context.DeadlineExceeded) {
			return AppError(op, commonv1.ErrorCode_ERROR_CODE_TIMEOUT, err.Error(), true, err)
		}
		return AppError(op, commonv1.ErrorCode_ERROR_CODE_INTERNAL, err.Error(), true, err)
	}
	for _, d := range st.Details() {
		if e, ok := d.(*commonv1.Error); ok && e.GetCode() != commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED {
			return AppError(op, e.GetCode(), firstNonEmpty(e.GetMessage(), st.Message()), e.GetRetryable(), err)
		}
	}
	return AppError(op, CodeFromGRPC(st.Code()), st.Message(), false, err)
}

// FromResult converts an in-band msn.common.v1.Error result (RPCs returning Error) into an error; nil when ok.
func FromResult(op string, e *commonv1.Error) error {
	if e == nil || e.GetCode() == commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED {
		return nil
	}
	return AppError(op, e.GetCode(), e.GetMessage(), e.GetRetryable(), nil)
}

// ErrorType returns the ApplicationError type of err (the ErrorCode name), or "".
func ErrorType(err error) string {
	var appErr *temporal.ApplicationError
	if errors.As(err, &appErr) {
		return appErr.Type()
	}
	return ""
}

func firstNonEmpty(xs ...string) string {
	for _, x := range xs {
		if x != "" {
			return x
		}
	}
	return ""
}

func sortStrings(xs []string) {
	for i := 1; i < len(xs); i++ {
		for k := i; k > 0 && xs[k] < xs[k-1]; k-- {
			xs[k], xs[k-1] = xs[k-1], xs[k]
		}
	}
}
