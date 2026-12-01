package deploy

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// TestMain doubles as a tiny "deploy command": when MSN_DEPLOY_TEST_HELPER is set the test binary behaves like a
// deployment script (prints its MSN_* env, exits with the requested code) — portable, no shell needed.
func TestMain(m *testing.M) {
	if mode := os.Getenv("MSN_DEPLOY_TEST_HELPER"); mode != "" {
		fmt.Println("deploying", os.Getenv("MSN_RELEASE_VERSION"), "mode", os.Getenv("MSN_DEPLOY_MODE"), "to", os.Getenv("MSN_ENVIRONMENT"))
		fmt.Println("artifacts", os.Getenv("MSN_ARTIFACTS"), "rollback_to", os.Getenv("MSN_ROLLBACK_TO_VERSION"), "custom", os.Getenv("CUSTOM"))
		fmt.Fprintln(os.Stderr, "warning: line on stderr")
		if mode == "fail" {
			os.Exit(3)
		}
		if mode == "sleep" {
			time.Sleep(5 * time.Second)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type logs struct {
	mu    sync.Mutex
	lines []string
}

func (l *logs) log(stream, line string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, stream+": "+line)
}
func (l *logs) text() string { l.mu.Lock(); defer l.mu.Unlock(); return strings.Join(l.lines, "\n") }

func cfg(t *testing.T, v map[string]any) json.RawMessage {
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return b
}

func noSleep(context.Context, time.Duration) error { return nil }

func TestLocalProcessValidate(t *testing.T) {
	d := LocalProcess{}
	require.NoError(t, d.Validate(cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": "http://localhost:1/h"})))
	require.ErrorContains(t, d.Validate(cfg(t, map[string]any{"healthUrl": "http://x/h"})), "command")
	require.ErrorContains(t, d.Validate(cfg(t, map[string]any{"command": []string{"x"}})), "healthUrl")
	require.ErrorContains(t, d.Validate(cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": "file:///etc/passwd"})), "http")
	require.ErrorContains(t, d.Validate(cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": "http://x/h", "shell": "rm -rf /"})), "unknown field")
	require.ErrorContains(t, d.Validate(cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": "http://x/h", "env": map[string]string{"MSN_RELEASE_ID": "x"}})), "reserved")
	require.ErrorContains(t, d.Validate(cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": "http://x/h", "canary": map[string]any{"windowSec": 5, "minSuccessRatio": 2}})), "minSuccessRatio")
}

func TestLocalProcessRunsArgvWithReleaseEnvAndStreamsLogs(t *testing.T) {
	t.Setenv("MSN_DEPLOY_TEST_HELPER", "ok")
	var l logs
	c := cfg(t, map[string]any{"command": []string{os.Args[0], "-test.run=^$"}, "healthUrl": "http://localhost:1/h", "env": map[string]string{"CUSTOM": "yes"}})
	err := LocalProcess{}.Run(context.Background(), Request{Mode: ModeDeploy, ReleaseID: "rel_1", Version: "1.2.0", Environment: "staging", DeploymentID: "dep_1", Artifacts: []Artifact{{Name: "api", Digest: "sha256:abc"}}, Config: c}, l.log)
	require.NoError(t, err)
	out := l.text()
	require.Contains(t, out, "stdout: deploying 1.2.0 mode deploy to staging")
	require.Contains(t, out, `"digest":"sha256:abc"`)
	require.Contains(t, out, "custom yes")
	require.Contains(t, out, "stderr: warning: line on stderr")
	require.Contains(t, out, "system: deploy: exit 0")
}

func TestLocalProcessFailureTimeoutAndModes(t *testing.T) {
	base := map[string]any{"command": []string{os.Args[0], "-test.run=^$"}, "healthUrl": "http://localhost:1/h"}
	t.Setenv("MSN_DEPLOY_TEST_HELPER", "fail")
	var l logs
	err := LocalProcess{}.Run(context.Background(), Request{Mode: ModeDeploy, Version: "1", Config: cfg(t, base)}, l.log)
	require.ErrorContains(t, err, "deploy command failed")

	t.Setenv("MSN_DEPLOY_TEST_HELPER", "sleep")
	base["timeoutSec"] = 1
	err = LocalProcess{}.Run(context.Background(), Request{Mode: ModeDeploy, Version: "1", Config: cfg(t, base)}, l.log)
	require.ErrorContains(t, err, "timed out")

	t.Setenv("MSN_DEPLOY_TEST_HELPER", "ok")
	delete(base, "timeoutSec")
	require.ErrorContains(t, LocalProcess{}.Run(context.Background(), Request{Mode: ModeUndeploy, Config: cfg(t, base)}, l.log), "undeployCommand")
	var l2 logs
	require.NoError(t, LocalProcess{}.Run(context.Background(), Request{Mode: ModeRollback, Version: "1.1.0", RollbackToVersion: "1.1.0", Config: cfg(t, base)}, l2.log))
	require.Contains(t, l2.text(), "deploying 1.1.0 mode rollback")
	require.Contains(t, l2.text(), "rollback_to 1.1.0")
}

func TestVerifyAgainstHTTPServer(t *testing.T) {
	var healthCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			if healthCalls.Add(1) < 3 { // not ready for the first two probes
				w.WriteHeader(503)
				return
			}
			_, _ = w.Write([]byte("ok"))
		case "/api/version":
			_, _ = w.Write([]byte(`{"version":"1.2.0"}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	c := cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": srv.URL + "/health", "healthTimeoutSec": 10, "healthIntervalSec": 1,
		"smoke": []map[string]any{{"name": "version", "url": srv.URL + "/api/version", "contains": "1.2.0"}}, "canary": map[string]any{"windowSec": 4, "intervalSec": 1}})
	rep, err := Verifier{Sleep: noSleep}.Verify(context.Background(), LocalProcess{}, c)
	require.NoError(t, err)
	require.True(t, rep.Healthy)
	require.True(t, rep.Passed(), rep.FailureSummary())
	require.Len(t, rep.Kinds, 3)
	require.Equal(t, 4, rep.Kinds[1].Examined)
	require.Equal(t, 5, rep.Kinds[2].Examined) // 1 smoke + 4 canary after healthy
	require.Equal(t, 3, rep.Kinds[2].Observations["warmup_probes"])
	require.InDelta(t, 1.0, rep.Kinds[2].Observations["success_ratio"], 0.001)

	bad := cfg(t, map[string]any{"command": []string{"x"}, "healthUrl": srv.URL + "/health", "smoke": []map[string]any{{"name": "missing", "url": srv.URL + "/nope"}}, "canary": map[string]any{"windowSec": 0}})
	rep, err = Verifier{Sleep: noSleep}.Verify(context.Background(), LocalProcess{}, bad)
	require.NoError(t, err)
	require.False(t, rep.Passed())
	require.False(t, rep.Kinds[0].Passed)
	require.Contains(t, rep.FailureSummary(), "missing")
}

func TestVerifyUnhealthyMarksOthersNotRun(t *testing.T) {
	rec := &Recorder{}
	c := cfg(t, map[string]any{"outcome": "fail_health", "healthTimeoutSec": 3, "healthIntervalSec": 1})
	rep, err := Verifier{Sleep: noSleep}.Verify(context.Background(), Noop{Rec: rec}, c)
	require.NoError(t, err)
	require.False(t, rep.Healthy)
	require.False(t, rep.Passed())
	require.True(t, rep.Kinds[1].NotRun)
	require.True(t, rep.Kinds[2].NotRun)
	require.Equal(t, 4, rep.Kinds[0].Examined) // probes at 0,1,2,3 s
}

func TestNoopScriptsAndRecords(t *testing.T) {
	rec := &Recorder{}
	n := Noop{Rec: rec}
	require.ErrorContains(t, n.Validate(cfg(t, map[string]any{"outcome": "explode"})), "outcome")
	var l logs
	require.NoError(t, n.Run(context.Background(), Request{Mode: ModeDeploy, DeploymentID: "d1", Version: "2", Config: cfg(t, map[string]any{"logLines": 2})}, l.log))
	require.Equal(t, 2, strings.Count(l.text(), "step"))
	require.Error(t, n.Run(context.Background(), Request{Mode: ModeDeploy, DeploymentID: "d2", Config: cfg(t, map[string]any{"outcome": "fail_deploy"})}, l.log))
	require.Error(t, n.Run(context.Background(), Request{Mode: ModeRollback, DeploymentID: "d3", Config: cfg(t, map[string]any{"outcome": "fail_rollback"})}, l.log))
	for _, k := range []struct {
		outcome string
		failed  string
	}{{"fail_smoke", "smoke"}, {"fail_canary", "canary"}} {
		rep, err := Verifier{Sleep: noSleep}.Verify(context.Background(), n, cfg(t, map[string]any{"outcome": k.outcome, "canary": map[string]any{"windowSec": 0}}))
		require.NoError(t, err)
		require.False(t, rep.Passed())
		require.Contains(t, rep.FailureSummary(), k.failed)
	}
	rep, err := Verifier{Sleep: noSleep}.Verify(context.Background(), n, cfg(t, map[string]any{"canary": map[string]any{"windowSec": 10, "intervalSec": 5}}))
	require.NoError(t, err)
	require.True(t, rep.Passed())
	require.Len(t, rec.Runs("d1"), 1)
	require.NotEmpty(t, rec.Calls())
	rec.Reset()
	require.Empty(t, rec.Calls())
}

func TestRegistry(t *testing.T) {
	r := Default()
	d, err := r.Get("local-process")
	require.NoError(t, err)
	require.Equal(t, "local-process", d.Name())
	_, err = r.Get("k8s")
	require.ErrorContains(t, err, "noop")
}
