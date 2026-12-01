// Package telemetry exposes /healthz, /readyz and Prometheus /metrics (port 9464).
package telemetry

import (
	"context"
	"net"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Metrics implements activities.Observer and server.Observer.
type Metrics struct {
	Registry   *prometheus.Registry
	activities *prometheus.CounterVec
	submits    *prometheus.CounterVec
	signals    *prometheus.CounterVec
	ready      atomic.Bool
}

// NewMetrics registers the orchestrator metrics plus Go/process collectors.
func NewMetrics() *Metrics {
	r := prometheus.NewRegistry()
	m := &Metrics{
		Registry: r,
		activities: prometheus.NewCounterVec(prometheus.CounterOpts{Namespace: "msn", Subsystem: "orchestrator", Name: "activity_total",
			Help: "Activity executions by name and error type (empty = ok)."}, []string{"activity", "error_type"}),
		submits: prometheus.NewCounterVec(prometheus.CounterOpts{Namespace: "msn", Subsystem: "orchestrator", Name: "submit_total",
			Help: "SubmitWorkItem calls by outcome (started|reused)."}, []string{"outcome"}),
		signals: prometheus.NewCounterVec(prometheus.CounterOpts{Namespace: "msn", Subsystem: "orchestrator", Name: "signal_total",
			Help: "Signals by name and acceptance."}, []string{"signal", "accepted"}),
	}
	r.MustRegister(m.activities, m.submits, m.signals, prometheus.NewGoCollector(), prometheus.NewProcessCollector(prometheus.ProcessCollectorOpts{}))
	return m
}

func (m *Metrics) ActivityDone(name, errType string) {
	m.activities.WithLabelValues(name, errType).Inc()
}

func (m *Metrics) Submitted(reused bool) {
	o := "started"
	if reused {
		o = "reused"
	}
	m.submits.WithLabelValues(o).Inc()
}

func (m *Metrics) Signalled(name string, ok bool) {
	a := "false"
	if ok {
		a = "true"
	}
	m.signals.WithLabelValues(name, a).Inc()
}

// SetReady flips /readyz.
func (m *Metrics) SetReady(v bool) { m.ready.Store(v) }

// Handler serves the health and metrics endpoints.
func (m *Metrics) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	mux.HandleFunc("/readyz", func(w http.ResponseWriter, _ *http.Request) {
		if !m.ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("not ready"))
			return
		}
		_, _ = w.Write([]byte("ready"))
	})
	mux.Handle("/metrics", promhttp.HandlerFor(m.Registry, promhttp.HandlerOpts{}))
	return mux
}

// Serve runs the HTTP endpoints until ctx is done.
func (m *Metrics) Serve(ctx context.Context, addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	srv := &http.Server{Handler: m.Handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}
