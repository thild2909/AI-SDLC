package service

import (
	"github.com/prometheus/client_golang/prometheus"
)

// Metrics of the harness runner (docs/06 §9). msn_harness_dispatch_backlog is the KEDA scaling signal.
type Metrics struct {
	Registry      *prometheus.Registry
	Backlog       prometheus.GaugeFunc
	Sessions      *prometheus.GaugeVec
	Capacity      prometheus.Gauge
	Outcomes      *prometheus.CounterVec
	Turns         prometheus.Counter
	ToolCalls     *prometheus.CounterVec
	Attributions  *prometheus.CounterVec
	BreakerTrips  *prometheus.CounterVec
	Rejections    prometheus.Counter
	Checkpoints   *prometheus.CounterVec
	Interventions *prometheus.CounterVec
}

// NewMetrics registers all metrics; backlog is computed on scrape.
func NewMetrics(backlog func() float64) *Metrics {
	r := prometheus.NewRegistry()
	m := &Metrics{
		Registry:      r,
		Backlog:       prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "msn_harness_dispatch_backlog", Help: "Sessions waiting for a runner slot or sandbox (KEDA scaling signal)"}, backlog),
		Sessions:      prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "msn_harness_sessions", Help: "Sessions on this runner by state"}, []string{"state"}),
		Capacity:      prometheus.NewGauge(prometheus.GaugeOpts{Name: "msn_harness_capacity", Help: "Configured concurrent session slots"}),
		Outcomes:      prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_harness_session_outcomes_total", Help: "Session outcomes"}, []string{"outcome"}),
		Turns:         prometheus.NewCounter(prometheus.CounterOpts{Name: "msn_harness_turns_total", Help: "Executor turns"}),
		ToolCalls:     prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_harness_tool_calls_total", Help: "Tool calls by result"}, []string{"result"}),
		Attributions:  prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_harness_attributions_total", Help: "Failure attributions by class"}, []string{"class"}),
		BreakerTrips:  prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_harness_breaker_trips_total", Help: "Breaker trips by kind"}, []string{"kind"}),
		Rejections:    prometheus.NewCounter(prometheus.CounterOpts{Name: "msn_harness_completion_rejections_total", Help: "Completion claims rejected by the guard"}),
		Checkpoints:   prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_harness_checkpoints_total", Help: "Checkpoints by kind"}, []string{"kind"}),
		Interventions: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "msn_harness_interventions_total", Help: "Human interventions by type"}, []string{"type"}),
	}
	r.MustRegister(m.Backlog, m.Sessions, m.Capacity, m.Outcomes, m.Turns, m.ToolCalls, m.Attributions, m.BreakerTrips, m.Rejections, m.Checkpoints, m.Interventions,
		prometheus.NewGoCollector(), prometheus.NewProcessCollector(prometheus.ProcessCollectorOpts{}))
	return m
}

// Observe maps loop events to metrics.
func (m *Metrics) Observe(typ string, data map[string]any) {
	switch typ {
	case "turn.started":
		m.Turns.Inc()
	case "tool.completed":
		m.ToolCalls.WithLabelValues("ok").Inc()
	case "tool.failed":
		m.ToolCalls.WithLabelValues("error").Inc()
	case "tool.denied":
		m.ToolCalls.WithLabelValues("denied").Inc()
	case "failure.attributed":
		m.Attributions.WithLabelValues(str(data["class"])).Inc()
	case "harness.breaker_tripped":
		m.BreakerTrips.WithLabelValues(str(data["kind"])).Inc()
	case "completion.rejected":
		m.Rejections.Inc()
	case "checkpoint.created":
		m.Checkpoints.WithLabelValues(str(data["kind"])).Inc()
	}
}

func str(v any) string {
	s, _ := v.(string)
	if s == "" {
		return "unknown"
	}
	return s
}
