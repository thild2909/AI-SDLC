package tracing

import (
	temporalotel "go.temporal.io/sdk/contrib/opentelemetry"
	"go.temporal.io/sdk/interceptor"
)

// TemporalInterceptors returns the Temporal OpenTelemetry tracing interceptor when tracing is enabled (nil
// otherwise). Set on client.Options.Interceptors, it also applies to workers built from that client: the trace
// context travels in Temporal headers from StartWorkflow (gRPC SubmitWorkItem) through workflow and activity
// spans into the activities' outgoing gRPC calls (ai, platform).
func TemporalInterceptors() ([]interceptor.ClientInterceptor, error) {
	if !Enabled() {
		return nil, nil
	}
	ic, err := temporalotel.NewTracingInterceptor(temporalotel.TracerOptions{})
	if err != nil {
		return nil, err
	}
	return []interceptor.ClientInterceptor{ic}, nil
}
