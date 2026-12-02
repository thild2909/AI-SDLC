package app

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/telemetry"
	"go.temporal.io/sdk/client"
)

type fakeHealth struct{ down atomic.Bool }

func (f *fakeHealth) CheckHealth(context.Context, *client.CheckHealthRequest) (*client.CheckHealthResponse, error) {
	if f.down.Load() {
		return nil, errors.New("dial tcp 127.0.0.1:7233: connection refused")
	}
	return &client.CheckHealthResponse{}, nil
}

func readyz(t *testing.T, m *telemetry.Metrics) (int, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	m.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	b, _ := io.ReadAll(rec.Result().Body)
	return rec.Code, string(b)
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition not reached")
}

// Temporal going away must flip /readyz and the gRPC health status (it used to stay ready forever).
func TestWatchTemporalFlipsReadiness(t *testing.T) {
	m := telemetry.NewMetrics()
	m.SetReady(true)
	var mu sync.Mutex
	var changes []bool
	m.OnTemporalChange(func(up bool) { mu.Lock(); changes = append(changes, up); mu.Unlock() })
	h := &fakeHealth{}
	h.down.Store(true)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go WatchTemporal(ctx, h, m, 10*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

	waitFor(t, func() bool { return !m.TemporalUp() })
	if code, body := readyz(t, m); code != http.StatusServiceUnavailable || body != "temporal unreachable" {
		t.Fatalf("readyz while temporal down = %d %q", code, body)
	}
	h.down.Store(false)
	waitFor(t, func() bool { return m.TemporalUp() })
	if code, _ := readyz(t, m); code != http.StatusOK {
		t.Fatalf("readyz after recovery = %d", code)
	}
	cancel()
	mu.Lock()
	defer mu.Unlock()
	if len(changes) != 2 || changes[0] != false || changes[1] != true {
		t.Fatalf("listener should fire once per change, got %v", changes)
	}
}

func TestGRPCHealthFollowsTemporal(t *testing.T) {
	m := telemetry.NewMetrics()
	if servingStatus(m.TemporalUp()).String() != "SERVING" {
		t.Fatal("starts SERVING")
	}
	if !m.SetTemporalUp(false) || m.SetTemporalUp(false) {
		t.Fatal("SetTemporalUp reports a change only once")
	}
	if servingStatus(m.TemporalUp()).String() != "NOT_SERVING" {
		t.Fatal("NOT_SERVING while temporal is down")
	}
}
