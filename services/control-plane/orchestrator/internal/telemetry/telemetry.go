// Package telemetry exposes /healthz, /readyz and Prometheus /metrics (port 9464).
package telemetry

import (
	"context"
	"net"
	"net/http"
	"sync"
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
	temporal   prometheus.Gauge
	ready      atomic.Bool
	// temporalDown is set by the Temporal health watch (app.WatchTemporal): while Temporal is unreachable no workflow
	// or activity can run, so /readyz must say so instead of reporting ready forever.
	temporalDown atomic.Bool
	mu           sync.Mutex
	onTemporal   []func(up bool)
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
		temporal: prometheus.NewGauge(prometheus.GaugeOpts{Namespace: "msn", Subsystem: "orchestrator", Name: "temporal_up",
			Help: "1 when the Temporal frontend answers health checks, 0 when it is unreachable."}),
	}
	m.temporal.Set(1)
	r.MustRegister(m.activities, m.submits, m.signals, m.temporal, prometheus.NewGoCollector(), prometheus.NewProcessCollector(prometheus.ProcessCollectorOpts{}))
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

// SetTemporalUp records the Temporal health; /readyz is 503 while it is down. Listeners run on every change only.
func (m *Metrics) SetTemporalUp(up bool) (changed bool) {
	changed = m.temporalDown.Swap(!up) == up
	if up {
		m.temporal.Set(1)
	} else {
		m.temporal.Set(0)
	}
	if changed {
		m.mu.Lock()
		ls := append([]func(bool){}, m.onTemporal...)
		m.mu.Unlock()
		for _, f := range ls {
			f(up)
		}
	}
	return changed
}

// TemporalUp reports the last observed Temporal health (true until a check fails).
func (m *Metrics) TemporalUp() bool { return !m.temporalDown.Load() }

// OnTemporalChange registers a listener for Temporal health changes (e.g. the gRPC health status).
func (m *Metrics) OnTemporalChange(f func(up bool)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onTemporal = append(m.onTemporal, f)
}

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
		if m.temporalDown.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("temporal unreachable"))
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
