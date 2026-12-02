// Package config is the typed, env-sourced configuration of the orchestrator (no behaviour in config).
package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

// Config holds every operational setting.
type Config struct {
	GRPCPort          int                  // MSN_ORCHESTRATOR_PORT (50101)
	MetricsPort       int                  // MSN_ORCHESTRATOR_METRICS_PORT (9464): /healthz, /readyz, /metrics
	TemporalAddress   string               // MSN_TEMPORAL_ADDRESS (localhost:7233)
	TemporalNamespace string               // MSN_TEMPORAL_NAMESPACE (default)
	TaskQueue         string               // MSN_ORCHESTRATOR_TASK_QUEUE (msn-orchestration)
	AIAddr            string               // MSN_AI_ADDR (localhost:50051) — IntelligenceService, AgentGraphService, MemoryService
	PlatformAddr      string               // MSN_PLATFORM_ADDR (localhost:50071) — Work/Evidence/Inbox/EventService
	HarnessAddr       string               // MSN_HARNESS_ADDR — HarnessService.PublishResult (work item result); empty disables publishing
	PublishTimeout    time.Duration        // MSN_ORCHESTRATOR_PUBLISH_TIMEOUT (2m) per PublishResult call (git merges + diff)
	LeaseRecoveryCron string               // MSN_LEASE_RECOVERY_CRON ("* * * * *"); empty disables
	CallTimeout       time.Duration        // MSN_ORCHESTRATOR_CALL_TIMEOUT (25s) per gRPC call inside activities
	Lifecycle         model.Options        // MSN_WI_* timeouts and bounds (defaults in model.Options.WithDefaults)
	Release           model.ReleaseOptions // MSN_RELEASE_* timeouts (defaults in model.ReleaseOptions.WithDefaults)
	Project           model.ProjectOptions // MSN_PROJECT_* (ProjectLifecycle; defaults in model.ProjectOptions.WithDefaults)
}

// Load reads the environment.
func Load() (Config, error) {
	c := Config{
		TemporalAddress:   str("MSN_TEMPORAL_ADDRESS", "localhost:7233"),
		TemporalNamespace: str("MSN_TEMPORAL_NAMESPACE", "default"),
		TaskQueue:         str("MSN_ORCHESTRATOR_TASK_QUEUE", model.TaskQueue),
		AIAddr:            str("MSN_AI_ADDR", "localhost:50051"),
		PlatformAddr:      str("MSN_PLATFORM_ADDR", "localhost:50071"),
		HarnessAddr:       str("MSN_HARNESS_ADDR", ""),
		LeaseRecoveryCron: str("MSN_LEASE_RECOVERY_CRON", "* * * * *"),
	}
	var err error
	if c.GRPCPort, err = integer("MSN_ORCHESTRATOR_PORT", 50101); err != nil {
		return c, err
	}
	if c.MetricsPort, err = integer("MSN_ORCHESTRATOR_METRICS_PORT", 9464); err != nil {
		return c, err
	}
	if c.CallTimeout, err = duration("MSN_ORCHESTRATOR_CALL_TIMEOUT", 25*time.Second); err != nil {
		return c, err
	}
	if c.PublishTimeout, err = duration("MSN_ORCHESTRATOR_PUBLISH_TIMEOUT", 2*time.Minute); err != nil {
		return c, err
	}
	o := model.Options{}
	for _, d := range []struct {
		env string
		dst *time.Duration
	}{
		{"MSN_WI_ANSWER_TIMEOUT", &o.AnswerTimeout}, {"MSN_WI_APPROVAL_TIMEOUT", &o.ApprovalTimeout},
		{"MSN_WI_ESCALATION_TIMEOUT", &o.EscalationTimeout}, {"MSN_WI_GRAPH_POLL_INTERVAL", &o.GraphPollInterval},
		{"MSN_WI_GRAPH_RUN_TIMEOUT", &o.GraphRunTimeout}, {"MSN_WI_RELEASE_VERIFY_TIMEOUT", &o.ReleaseVerifyTimeout},
	} {
		if *d.dst, err = duration(d.env, 0); err != nil {
			return c, err
		}
	}
	var ttl int
	if ttl, err = integer("MSN_WI_LEASE_TTL_SEC", 0); err != nil {
		return c, err
	}
	o.LeaseTTLSeconds = int32(ttl)
	// agent self-delegation (wil-delegation): MSN_WI_DELEGATION=on enables it for new work items; limits
	// MSN_WI_DELEGATION_MAX_DEPTH (2), _MAX_PER_TASK (4), _MAX_PER_WORK_ITEM (16), _MAX_SE (SE1), _RUN_TIMEOUT (2h).
	// Needs MSN_HARNESS_ADDR (child sessions) and a platform able to register delegated tasks.
	if on := strings.ToLower(str("MSN_WI_DELEGATION", "")); on == "on" || on == "1" || on == "true" {
		d := &model.DelegationOptions{Enabled: true}
		for _, x := range []struct {
			env string
			dst *int
		}{{"MSN_WI_DELEGATION_MAX_DEPTH", &d.Limits.MaxDepth}, {"MSN_WI_DELEGATION_MAX_PER_TASK", &d.Limits.MaxPerTask}, {"MSN_WI_DELEGATION_MAX_PER_WORK_ITEM", &d.Limits.MaxPerWorkItem}} {
			if *x.dst, err = integer(x.env, 0); err != nil {
				return c, err
			}
		}
		d.Limits.MaxSE = domain.SideEffect(strings.ToUpper(str("MSN_WI_DELEGATION_MAX_SE", "")))
		if d.RunTimeout, err = duration("MSN_WI_DELEGATION_RUN_TIMEOUT", 0); err != nil {
			return c, err
		}
		d.Limits = d.Limits.WithDefaults()
		o.Delegation = d
	}
	c.Lifecycle = o.WithDefaults()
	r := model.ReleaseOptions{}
	for _, d := range []struct {
		env string
		dst *time.Duration
	}{
		{"MSN_RELEASE_APPROVAL_TIMEOUT", &r.ApprovalTimeout}, {"MSN_RELEASE_FREEZE_MAX_WAIT", &r.FreezeMaxWait},
		{"MSN_RELEASE_VERIFY_TIMEOUT", &r.VerifyTimeout}, {"MSN_RELEASE_DEPLOY_TIMEOUT", &r.DeployTimeout},
	} {
		if *d.dst, err = duration(d.env, 0); err != nil {
			return c, err
		}
	}
	c.Release = r.WithDefaults()
	var po model.ProjectOptions
	for _, d := range []struct {
		env string
		dst *time.Duration
	}{
		{"MSN_PROJECT_POLL_INTERVAL", &po.PollInterval}, {"MSN_PROJECT_ANSWER_TIMEOUT", &po.AnswerTimeout},
		{"MSN_PROJECT_APPROVAL_TIMEOUT", &po.ApprovalTimeout}, {"MSN_PROJECT_RELEASE_TIMEOUT", &po.ReleaseTimeout},
	} {
		if *d.dst, err = duration(d.env, 0); err != nil {
			return c, err
		}
	}
	c.Project = po.WithDefaults()
	return c, nil
}

func str(k, def string) string {
	if v, ok := os.LookupEnv(k); ok {
		return v
	}
	return def
}

func integer(k string, def int) (int, error) {
	v, ok := os.LookupEnv(k)
	if !ok || v == "" {
		return def, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", k, err)
	}
	return n, nil
}

func duration(k string, def time.Duration) (time.Duration, error) {
	v, ok := os.LookupEnv(k)
	if !ok || v == "" {
		return def, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", k, err)
	}
	return d, nil
}
