package hooks

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

// ErrUnauthorized is returned by a NativeHookHandler for an unknown session / bad token.
var ErrUnauthorized = errors.New("hook: unauthorized")

// NativeHookHandler decides a vendor hook call for an authenticated session.
type NativeHookHandler interface {
	HandleNativeHook(ctx context.Context, sessionID, bearer string, req WireRequest) (WireResponse, error)
}

// MaxHookBody bounds the request size.
const MaxHookBody = 1 << 20

// HTTPHandler serves POST /v1/hooks/claude-code for the hook shim running inside the sandbox.
// Authentication: per-session bearer token (Authorization: Bearer …) + X-MSN-Session header.
func HTTPHandler(h NativeHookHandler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/hooks/claude-code", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		auth := r.Header.Get("Authorization")
		token, ok := strings.CutPrefix(auth, "Bearer ")
		sid := r.Header.Get("X-MSN-Session")
		if !ok || token == "" || sid == "" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, MaxHookBody+1))
		if err != nil {
			http.Error(w, "read error", http.StatusBadRequest)
			return
		}
		// The body is in: lift the server's ReadTimeout for the rest of the request. Otherwise net/http's background
		// read hits that deadline while the handler still runs and CANCELS the request context — capping the inline
		// wait of a pre-tool hook for an Inbox approval at ReadTimeout (30s) instead of the configured wait. A real
		// client disconnect still cancels the context.
		_ = http.NewResponseController(w).SetReadDeadline(time.Time{})
		var req WireRequest
		if len(body) > MaxHookBody {
			req = WireRequest{Protocol: WireProtocol, Truncated: true}
			_ = json.Unmarshal(body[:0], &req)
		} else if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
		if req.Protocol != WireProtocol {
			http.Error(w, "unsupported protocol", http.StatusBadRequest)
			return
		}
		if req.SessionID != "" && req.SessionID != sid {
			http.Error(w, "session mismatch", http.StatusUnauthorized)
			return
		}
		resp, err := h.HandleNativeHook(r.Context(), sid, token, req)
		if errors.Is(err, ErrUnauthorized) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if err != nil {
			// Fail closed: the shim maps a deny on closed events and ignores it on open ones.
			resp = WireResponse{Verdict: Deny, Reason: "harness error (fail-closed): " + err.Error()}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})
	return mux
}
