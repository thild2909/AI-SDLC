package egressproxy

import (
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// Metrics of the proxy (nil-safe).
type Metrics struct {
	Registry  *prometheus.Registry
	decisions *prometheus.CounterVec
	subst     *prometheus.CounterVec
}

// NewMetrics registers msn_egress_* collectors on a fresh registry.
func NewMetrics() *Metrics {
	r := prometheus.NewRegistry()
	m := &Metrics{Registry: r,
		decisions: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_egress_decisions_total", Help: "Egress proxy decisions by sandbox profile, mode (http|mitm|tunnel|infra|connect|auth) and result."},
			[]string{"profile", "mode", "result"}),
		subst: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_egress_credentials_substituted_total", Help: "Credential placeholders substituted by the egress proxy."},
			[]string{"profile"}),
	}
	r.MustRegister(m.decisions, m.subst)
	return m
}

func (m *Metrics) decision(profile, mode string, allowed bool) {
	if m == nil {
		return
	}
	res := "denied"
	if allowed {
		res = "allowed"
	}
	m.decisions.WithLabelValues(profile, mode, res).Inc()
}

func (m *Metrics) substituted(profile string, n int) {
	if m == nil {
		return
	}
	m.subst.WithLabelValues(profile).Add(float64(n))
}

// AdminHandler serves the harness-facing API (bind it to a port sandboxes cannot reach):
//
//	PUT    /v1/sandboxes/{id}  sandbox.EgressRegistration → 204
//	DELETE /v1/sandboxes/{id}  → 200 sandbox.EgressSummary (404 unknown)
//	GET    /v1/ca.pem          interception CA certificate (404 without a CA)
//	GET    /healthz, /metrics
//
// token (bearer) guards /v1/sandboxes; /v1/ca.pem, /healthz and /metrics are public.
func AdminHandler(reg *Registry, ca *CA, m *Metrics, token string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	if m != nil {
		mux.Handle("/metrics", promhttp.HandlerFor(m.Registry, promhttp.HandlerOpts{}))
	}
	mux.HandleFunc("/v1/ca.pem", func(w http.ResponseWriter, _ *http.Request) {
		if ca == nil {
			http.NotFound(w, nil)
			return
		}
		w.Header().Set("Content-Type", "application/x-pem-file")
		_, _ = w.Write(ca.CertPEM())
	})
	mux.HandleFunc("/v1/sandboxes/", func(w http.ResponseWriter, r *http.Request) {
		if token != "" {
			got, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		id := strings.TrimPrefix(r.URL.Path, "/v1/sandboxes/")
		if !sandboxIDRe.MatchString(id) {
			http.Error(w, "invalid sandbox id", http.StatusBadRequest)
			return
		}
		switch r.Method {
		case http.MethodPut:
			var reg0 sandbox.EgressRegistration
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&reg0); err != nil {
				http.Error(w, "invalid registration: "+err.Error(), http.StatusBadRequest)
				return
			}
			if reg0.SandboxID != id {
				http.Error(w, "sandbox_id does not match the path", http.StatusBadRequest)
				return
			}
			if err := reg.Put(reg0); err != nil {
				http.Error(w, "invalid registration: "+err.Error(), http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case http.MethodDelete:
			s, ok := reg.Delete(id)
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(s)
		default:
			w.Header().Set("Allow", "PUT, DELETE")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	return mux
}
