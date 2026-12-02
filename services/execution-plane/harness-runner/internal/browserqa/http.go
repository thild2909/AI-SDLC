package browserqa

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/visual"
	"google.golang.org/protobuf/types/known/structpb"
)

const maxBody = 1 << 20

// Handler serves POST /v1/browser-qa. token (optional) is a bearer token the caller must present.
// Status: 200 {results}; 400 BAD_INPUT; 401; 405; 412 SANDBOX_NOT_ATTESTED; 429 BUSY; 502 runner/driver failure;
// 504 TIMEOUT. Error bodies are {"error":{"code","message"}}.
func Handler(r *Runner, token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		if q.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeErr(w, http.StatusMethodNotAllowed, "BAD_INPUT", "method not allowed")
			return
		}
		if token != "" {
			got, _ := strings.CutPrefix(q.Header.Get("Authorization"), "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				writeErr(w, http.StatusUnauthorized, "PERMISSION_DENIED", "unauthorized")
				return
			}
		}
		var req Request
		dec := json.NewDecoder(http.MaxBytesReader(w, q.Body, maxBody))
		if err := dec.Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "BAD_INPUT", "invalid JSON body: "+clip(err.Error(), 200))
			return
		}
		results, err := r.Run(q.Context(), req)
		if err != nil {
			code := herr.CodeOf(err)
			writeErr(w, StatusFor(code), string(code), clip(err.Error(), 1000))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(Response{Results: results})
	})
}

// StatusFor maps a harness error code to the HTTP status the gateway connector understands (412 ⇒ not attested).
func StatusFor(c herr.Code) int {
	switch c {
	case herr.BadInput:
		return http.StatusBadRequest
	case herr.SandboxNotAttested, herr.PlatformBlocked:
		return http.StatusPreconditionFailed
	case herr.Busy, herr.RateLimited:
		return http.StatusTooManyRequests
	case herr.Timeout:
		return http.StatusGatewayTimeout
	case herr.PermissionDenied, herr.PolicyDeny:
		return http.StatusForbidden
	case herr.UpstreamBroken, herr.UpstreamTransient:
		return http.StatusBadGateway
	}
	return http.StatusInternalServerError
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	if status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "5")
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": code, "message": msg}})
}

// MaxEvidencePNG: screenshots up to this size are stored inline in the evidence record (gRPC messages are limited to
// 4 MiB); larger ones are recorded by hash only.
const MaxEvidencePNG = 2 << 20

// EvidenceStore records screenshots through the platform EvidenceService (kind `browser_qa_screenshot`) and returns
// "evidence:<id>" refs.
type EvidenceStore struct {
	Evidence clients.Evidence
	Now      func() time.Time
}

func (e *EvidenceStore) PutScreenshot(ctx context.Context, s Screenshot) (string, error) {
	data := map[string]any{"url": s.URL, "viewport": s.Viewport, "content_type": "image/png", "sha256": s.SHA256, "bytes": len(s.PNG),
		"sandbox_id": s.SandboxID, "attestation_id": s.AttestationID}
	if len(s.PNG) <= MaxEvidencePNG {
		data["png_base64"] = base64.StdEncoding.EncodeToString(s.PNG)
	} else {
		data["truncated"] = true
	}
	return e.record(ctx, s, "browser_qa_screenshot", data)
}

// PutTrace records a Playwright trace (kind browser_qa_trace); large traces are recorded by hash only.
func (e *EvidenceStore) PutTrace(ctx context.Context, s Screenshot, zip []byte) (string, error) {
	sum := sha256.Sum256(zip)
	data := map[string]any{"url": s.URL, "viewport": s.Viewport, "content_type": "application/zip", "sha256": hex.EncodeToString(sum[:]), "bytes": len(zip),
		"sandbox_id": s.SandboxID, "attestation_id": s.AttestationID}
	if len(zip) <= MaxEvidencePNG {
		data["trace_base64"] = base64.StdEncoding.EncodeToString(zip)
	} else {
		data["truncated"] = true
	}
	return e.record(ctx, s, "browser_qa_trace", data)
}

// PutVisualDiff records one viewport's visual regression result (kind visual_diff; data = visual.Result JSON +
// url/sandbox/attestation). data.passed is null unless a comparison ran.
func (e *EvidenceStore) PutVisualDiff(ctx context.Context, s Screenshot, r visual.Result) (string, error) {
	b, err := json.Marshal(r)
	if err != nil {
		return "", err
	}
	var data map[string]any
	if err := json.Unmarshal(b, &data); err != nil {
		return "", err
	}
	data["url"], data["sandbox_id"], data["attestation_id"] = s.URL, s.SandboxID, s.AttestationID
	return e.record(ctx, s, "visual_diff", data)
}

func (e *EvidenceStore) record(ctx context.Context, s Screenshot, kind string, data map[string]any) (string, error) {
	if e.Evidence == nil {
		return "", errors.New("no evidence service")
	}
	now := time.Now
	if e.Now != nil {
		now = e.Now
	}
	payload := map[string]any{"kind": kind, "task_id": s.TaskID, "produced_by": "harness", "data": data,
		"at": now().UTC().Format(time.RFC3339Nano)}
	st, err := structpb.NewStruct(payload)
	if err != nil {
		return "", err
	}
	ref, err := e.Evidence.Record(ctx, &platformv1.RecordEvidenceRequest{Scope: &commonv1.TenantScope{TenantId: s.TenantID, Principal: "system:harness"}, Evidence: st})
	if err != nil {
		return "", err
	}
	if ref.GetEvidenceId() == "" {
		return "", errors.New("evidence service returned no id")
	}
	return "evidence:" + ref.GetEvidenceId(), nil
}
