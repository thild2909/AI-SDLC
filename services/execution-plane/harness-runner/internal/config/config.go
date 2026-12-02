// Package config is the typed, validated runtime configuration of the harness runner (environment variables).
// Behaviour (tier profiles, sandbox profiles, hooks, breakers) is code; only operational settings live here.
package config

import (
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// Config of the harness runner.
type Config struct {
	GRPCPort      int
	MetricsPort   int
	HookPort      int
	HookPublicURL string // URL of the hook endpoint as seen from inside the sandbox (via the egress proxy)
	// Model relay (internal/relay): gateway URL for minting session tokens (host side), the harness service token, and
	// the gateway URL as seen from inside the sandbox. All three set ⇒ agent CLIs call models through the gateway.
	ModelGatewayURL, ModelGatewayToken, ModelRelayPublicURL string
	// AdapterPrices (MSN_HARNESS_CLAUDE_PRICE="in,cached_in,out" USD per 1M tokens): cost of relayed Claude Code turns
	// at the real provider's price instead of the CLI's Anthropic list price.
	AdapterPrices map[string]adapters.ModelPrice
	// NativeApprovalWait (MSN_HARNESS_NATIVE_APPROVAL_WAIT, e.g. 10m): native pre-tool hooks wait inline this long for
	// an Inbox approval before pausing the session (the image's PreToolUse hook timeout must be longer).
	NativeApprovalWait time.Duration
	RunnerID           string
	Version            string

	DatabaseURL string // empty or "memory" ⇒ in-memory store (dev/test only)

	PlatformAddr string
	ToolsAddr    string
	GuardAddr    string
	AIAddr       string
	RPCTimeout   time.Duration

	SandboxDriver string // docker | kubernetes (alias k8s) | local | fake
	// Kubernetes driver (MSN_HARNESS_SANDBOX_DRIVER=kubernetes): one hardened pod per sandbox.
	K8s                  K8sConfig
	AllowUnisolated      bool
	AllowWeakerIsolation bool
	DockerRuntime        string
	ProxyNetwork         string
	EgressProxyURL       string
	PullImages           bool
	Images               map[sandbox.ProfileID]sandbox.ImageRef
	WorkspaceRoot        string
	AttestationKey       string
	PolicyBundleHash     string
	EgressDefaults       map[string]string

	DefaultAdapter string
	DefaultProfile sandbox.ProfileID
	AllowMock      bool
	MockScript     string // "contract" (default): contract-driven mock agent; "default": the factory mock
	WorkspaceGit   bool   // MSN_HARNESS_WORKSPACE_GIT_INIT: git-init host workspace dirs (legacy; superseded by SCM)
	SCM            bool   // MSN_HARNESS_SCM: per-work-item integration repo, upstream-head chaining + merge, published task heads
	SCMCheckout    bool   // MSN_HARNESS_SCM_CHECKOUT: clone repo_ref into the integration repo (implies SCM)
	// BenchFixturesDir (MSN_HARNESS_BENCH_FIXTURES_DIR): bench fixture bundles cloned for evaluation runs (implies SCM)
	BenchFixturesDir string
	ResultPush       bool   // MSN_HARNESS_RESULT_PUSH: push published results of cloned repos to the remote (needs SCM_CHECKOUT)
	ResultPrefix     string // MSN_HARNESS_RESULT_BRANCH_PREFIX: pushed result branch prefix (default msn/wi-, must start with msn/)
	// AllowUnhookedWrites (MSN_HARNESS_ALLOW_UNHOOKED_WRITES): let adapters without pre-tool hooks (codex) run in
	// writable profiles. Default false: they are confined to read-only profiles.
	AllowUnhookedWrites bool
	ClaudeBin           string
	CodexBin            string
	AgentRolesDir       string // MSN_HARNESS_AGENT_ROLES_DIR: agents/roles (role → output_schema for completion-claim validation)
	AllowedModels       []string
	// Cost/quality-aware routing (MSN_HARNESS_ROUTER_COST_AWARE): model prices/health from the model gateway admin API
	// (ModelGatewayURL + ModelGatewayToken) and adopted router weights from the AI AdoptionService
	// (target router_weights:<MSN_HARNESS_ROUTER_WEIGHTS>, default "default"), refreshed every RouterRefresh.
	RouterCostAware bool
	RouterWeights   string
	RouterRefresh   time.Duration
	// Context budget per model: (window − reserve) × share (MSN_HARNESS_CONTEXT_RESERVE_TOKENS, MSN_HARNESS_CONTEXT_SHARE).
	ContextReserveTokens int
	ContextShare         float64
	// Ensemble verification (MSN_HARNESS_ENSEMBLE=on, MSN_HARNESS_ENSEMBLE_MIN_TIER=T3, MSN_HARNESS_ENSEMBLE_ROLES,
	// MSN_HARNESS_ENSEMBLE_ADAPTERS e.g. "codex,claude-code").
	EnsembleEnabled  bool
	EnsembleMinTier  string
	EnsembleRoles    []string
	EnsembleAdapters []string
	// Agent self-delegation (MSN_HARNESS_DELEGATION=on) via the orchestrator (MSN_HARNESS_ORCHESTRATOR_ADDR, e.g.
	// localhost:50041; "" ⇒ delegation refused). MSN_HARNESS_DELEGATION_MAX (per session), _MAX_SE (SE1), _BUDGET_SHARE (0.5).
	OrchestratorAddr       string
	DelegationEnabled      bool
	DelegationMax          int
	DelegationMaxSE        string
	DelegationBudgetShare  float64
	DelegationPollInterval time.Duration
	DelegationWaitTimeout  time.Duration
	MaxSessions            int
	CheckpointEvery        int
	ShutdownGrace          time.Duration
	InterruptGrace         time.Duration
	ValidateLease          bool
	HookProfile            string
	// DisabledHooks (MSN_HARNESS_DISABLED_HOOKS, comma separated hook ids): kill switch for optional hooks. Protected
	// and fail-closed hooks are never disabled (hooks.Disableable; refused ids are logged at startup).
	DisabledHooks []string

	// BrowserQAToken (MSN_HARNESS_BROWSER_QA_TOKEN): bearer token required on POST /v1/browser-qa (empty ⇒ none;
	// the port must then only be reachable from the tool gateway). BrowserQAConcurrency bounds parallel runs.
	BrowserQAToken       string
	BrowserQAConcurrency int
	// CandidateOverlayTenants (MSN_HARNESS_CANDIDATE_OVERLAY_TENANTS, comma separated; default msn-bench): tenants whose
	// tasks may carry a Loop C candidate overlay (StartTaskRequest.candidate_overlay). Others are refused: no learning
	// from multi-tenant runs. "*" allows every tenant (explicit opt-in only).
	CandidateOverlayTenants []string
}

// K8sConfig configures the Kubernetes sandbox driver.
type K8sConfig struct {
	Namespace        string        // MSN_HARNESS_K8S_NAMESPACE (msn-sandboxes)
	RuntimeClass     string        // MSN_HARNESS_K8S_RUNTIME_CLASS (kata): kata | kata-qemu | kata-clh | kata-fc ⇒ microvm; gvisor | runc ⇒ container
	Kubeconfig       string        // MSN_HARNESS_K8S_KUBECONFIG; empty ⇒ in-cluster service account
	EgressPolicy     string        // MSN_HARNESS_K8S_EGRESS_POLICY (msn-sandbox-egress); "off" disables the existence check
	WorkspaceClaim   string        // MSN_HARNESS_K8S_WORKSPACE_PVC: RWX claim holding MSN_HARNESS_WORKSPACE_ROOT
	ServiceAccount   string        // MSN_HARNESS_K8S_SERVICE_ACCOUNT (token never mounted)
	ImagePullSecrets []string      // MSN_HARNESS_K8S_IMAGE_PULL_SECRETS (comma)
	PodStartTimeout  time.Duration // MSN_HARNESS_K8S_POD_START_TIMEOUT (3m)
}

func env(k, def string) string {
	if v, ok := os.LookupEnv(k); ok && v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) (int, error) {
	v := env(k, "")
	if v == "" {
		return def, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0, fmt.Errorf("%s must be an integer: %w", k, err)
	}
	return n, nil
}

func envBool(k string, def bool) bool {
	v := strings.ToLower(env(k, ""))
	if v == "" {
		return def
	}
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

func envFloat(k string, def float64) (float64, error) {
	v := env(k, "")
	if v == "" {
		return def, nil
	}
	return strconv.ParseFloat(v, 64)
}

func envDur(k string, def time.Duration) (time.Duration, error) {
	v := env(k, "")
	if v == "" {
		return def, nil
	}
	return time.ParseDuration(v)
}

// ParseImage parses "ref@sha256:<64hex>".
func ParseImage(s string) (sandbox.ImageRef, error) {
	ref, dg, ok := strings.Cut(s, "@")
	if !ok || ref == "" || !sandbox.ImageDigestRe.MatchString(dg) {
		return sandbox.ImageRef{}, fmt.Errorf("image %q must be pinned as ref@sha256:<digest>", s)
	}
	return sandbox.ImageRef{Ref: ref, Digest: dg}, nil
}

// Load reads and validates the configuration.
func Load() (*Config, error) {
	c := &Config{
		HookPublicURL:       env("MSN_HARNESS_HOOK_PUBLIC_URL", "http://host.docker.internal:8461"),
		ModelGatewayURL:     env("MSN_HARNESS_MODEL_GATEWAY_URL", ""),
		ModelGatewayToken:   env("MSN_HARNESS_MODEL_GATEWAY_TOKEN", ""),
		ModelRelayPublicURL: env("MSN_HARNESS_MODEL_RELAY_URL", ""),
		RunnerID:            env("MSN_HARNESS_RUNNER_ID", hostname()),
		Version:             env("MSN_HARNESS_VERSION", "0.1.0"),
		DatabaseURL:         env("MSN_DATABASE_URL", "postgresql://msn:msn_dev_password@localhost:15432/msn"),
		PlatformAddr:        env("MSN_PLATFORM_GRPC_ADDR", "localhost:50071"),
		ToolsAddr:           env("MSN_TOOL_GATEWAY_GRPC_ADDR", "localhost:50081"),
		GuardAddr:           env("MSN_GUARD_GRPC_ADDR", "localhost:50091"),
		AIAddr:              env("MSN_AI_GRPC_ADDR", "localhost:50051"),
		SandboxDriver:       env("MSN_HARNESS_SANDBOX_DRIVER", env("MSN_SANDBOX_DRIVER", "docker")),
		K8s: K8sConfig{
			Namespace: env("MSN_HARNESS_K8S_NAMESPACE", "msn-sandboxes"), RuntimeClass: env("MSN_HARNESS_K8S_RUNTIME_CLASS", "kata"),
			Kubeconfig: env("MSN_HARNESS_K8S_KUBECONFIG", ""), EgressPolicy: env("MSN_HARNESS_K8S_EGRESS_POLICY", "msn-sandbox-egress"),
			WorkspaceClaim: env("MSN_HARNESS_K8S_WORKSPACE_PVC", ""), ServiceAccount: env("MSN_HARNESS_K8S_SERVICE_ACCOUNT", ""),
			ImagePullSecrets: SplitList(env("MSN_HARNESS_K8S_IMAGE_PULL_SECRETS", "")),
		},
		BrowserQAToken:       env("MSN_HARNESS_BROWSER_QA_TOKEN", ""),
		AllowUnisolated:      envBool("MSN_HARNESS_ALLOW_UNISOLATED", false),
		AllowWeakerIsolation: envBool("MSN_HARNESS_ALLOW_WEAKER_ISOLATION", false),
		DockerRuntime:        env("MSN_HARNESS_DOCKER_RUNTIME", ""),
		ProxyNetwork:         env("MSN_HARNESS_PROXY_NETWORK", ""),
		EgressProxyURL:       env("MSN_HARNESS_EGRESS_PROXY_URL", ""),
		PullImages:           envBool("MSN_HARNESS_PULL_IMAGES", true),
		WorkspaceRoot:        env("MSN_HARNESS_WORKSPACE_ROOT", ""),
		AttestationKey:       env("MSN_HARNESS_ATTESTATION_KEY", ""),
		PolicyBundleHash:     env("MSN_HARNESS_POLICY_BUNDLE_HASH", "dev-bundle"),
		DefaultAdapter:       env("MSN_HARNESS_DEFAULT_ADAPTER", "claude-code"),
		DefaultProfile:       sandbox.ProfileID(env("MSN_HARNESS_DEFAULT_PROFILE", string(sandbox.DevBuild))),
		AllowMock:            envBool("MSN_HARNESS_ALLOW_MOCK", false),
		MockScript:           env("MSN_HARNESS_MOCK_SCRIPT", "contract"),
		WorkspaceGit:         envBool("MSN_HARNESS_WORKSPACE_GIT_INIT", false),
		SCM:                  envBool("MSN_HARNESS_SCM", false) || envBool("MSN_HARNESS_SCM_CHECKOUT", false) || env("MSN_HARNESS_BENCH_FIXTURES_DIR", "") != "",
		BenchFixturesDir:     env("MSN_HARNESS_BENCH_FIXTURES_DIR", ""),
		SCMCheckout:          envBool("MSN_HARNESS_SCM_CHECKOUT", false),
		ResultPush:           envBool("MSN_HARNESS_RESULT_PUSH", false),
		ResultPrefix:         env("MSN_HARNESS_RESULT_BRANCH_PREFIX", "msn/wi-"),
		AllowUnhookedWrites:  envBool("MSN_HARNESS_ALLOW_UNHOOKED_WRITES", false),
		ClaudeBin:            env("MSN_HARNESS_CLAUDE_BIN", "claude"),
		CodexBin:             env("MSN_HARNESS_CODEX_BIN", "codex"),
		AgentRolesDir:        env("MSN_HARNESS_AGENT_ROLES_DIR", ""),
		ValidateLease:        envBool("MSN_HARNESS_VALIDATE_LEASE", true),
		HookProfile:          env("MSN_HARNESS_HOOK_PROFILE", "standard"),
		Images:               map[sandbox.ProfileID]sandbox.ImageRef{},
		EgressDefaults: map[string]string{"org": env("MSN_HARNESS_EGRESS_ORG", "none"), "previewHost": env("MSN_HARNESS_PREVIEW_HOST", "preview.invalid"),
			"cloudApiHost": env("MSN_HARNESS_CLOUD_API_HOST", "cloud.invalid")},
	}
	// pushed result branches live under msn/ (the Tool Gateway opens result pull requests only from msn/ branches)
	if !strings.HasPrefix(c.ResultPrefix, "msn/") || strings.Contains(c.ResultPrefix, "..") || strings.ContainsAny(c.ResultPrefix, " ~^:?*[\\") {
		return nil, fmt.Errorf("MSN_HARNESS_RESULT_BRANCH_PREFIX must start with \"msn/\" and be a valid ref prefix, got %q", c.ResultPrefix)
	}
	var err error
	if c.GRPCPort, err = envInt("MSN_HARNESS_PORT", 50061); err != nil {
		return nil, err
	}
	if c.MetricsPort, err = envInt("MSN_HARNESS_METRICS_PORT", 9464); err != nil {
		return nil, err
	}
	if c.HookPort, err = envInt("MSN_HARNESS_HOOK_PORT", 8461); err != nil {
		return nil, err
	}
	if c.MaxSessions, err = envInt("MSN_HARNESS_MAX_SESSIONS", 4); err != nil {
		return nil, err
	}
	if c.CheckpointEvery, err = envInt("MSN_HARNESS_CHECKPOINT_EVERY_TURNS", 5); err != nil {
		return nil, err
	}
	if c.RPCTimeout, err = envDur("MSN_HARNESS_RPC_TIMEOUT", 10*time.Second); err != nil {
		return nil, err
	}
	if c.K8s.PodStartTimeout, err = envDur("MSN_HARNESS_K8S_POD_START_TIMEOUT", 3*time.Minute); err != nil {
		return nil, err
	}
	if c.K8s.EgressPolicy == "off" {
		c.K8s.EgressPolicy = ""
	}
	if c.BrowserQAConcurrency, err = envInt("MSN_HARNESS_BROWSER_QA_CONCURRENCY", 2); err != nil {
		return nil, err
	}
	if c.ShutdownGrace, err = envDur("MSN_HARNESS_SHUTDOWN_GRACE", 60*time.Second); err != nil {
		return nil, err
	}
	if c.InterruptGrace, err = envDur("MSN_HARNESS_INTERRUPT_GRACE", 15*time.Second); err != nil {
		return nil, err
	}
	c.RouterCostAware, c.RouterWeights = envBool("MSN_HARNESS_ROUTER_COST_AWARE", false), env("MSN_HARNESS_ROUTER_WEIGHTS", "default")
	if c.RouterRefresh, err = envDur("MSN_HARNESS_ROUTER_REFRESH", time.Minute); err != nil {
		return nil, err
	}
	if c.ContextReserveTokens, err = envInt("MSN_HARNESS_CONTEXT_RESERVE_TOKENS", 0); err != nil {
		return nil, err
	}
	if c.ContextShare, err = envFloat("MSN_HARNESS_CONTEXT_SHARE", 0); err != nil || c.ContextShare < 0 || c.ContextShare > 1 {
		return nil, fmt.Errorf("MSN_HARNESS_CONTEXT_SHARE must be a number in [0,1]: %v", err)
	}
	c.EnsembleEnabled, c.EnsembleMinTier = envBool("MSN_HARNESS_ENSEMBLE", false), strings.ToUpper(env("MSN_HARNESS_ENSEMBLE_MIN_TIER", "T3"))
	c.CandidateOverlayTenants = SplitList(env("MSN_HARNESS_CANDIDATE_OVERLAY_TENANTS", "msn-bench"))
	c.EnsembleRoles, c.EnsembleAdapters = SplitList(env("MSN_HARNESS_ENSEMBLE_ROLES", "")), SplitList(env("MSN_HARNESS_ENSEMBLE_ADAPTERS", ""))
	c.OrchestratorAddr, c.DelegationEnabled = env("MSN_HARNESS_ORCHESTRATOR_ADDR", ""), envBool("MSN_HARNESS_DELEGATION", false)
	c.DelegationMaxSE = strings.ToUpper(env("MSN_HARNESS_DELEGATION_MAX_SE", "SE1"))
	if c.DelegationMax, err = envInt("MSN_HARNESS_DELEGATION_MAX", 4); err != nil {
		return nil, err
	}
	if c.DelegationBudgetShare, err = envFloat("MSN_HARNESS_DELEGATION_BUDGET_SHARE", 0.5); err != nil || c.DelegationBudgetShare <= 0 || c.DelegationBudgetShare > 1 {
		return nil, fmt.Errorf("MSN_HARNESS_DELEGATION_BUDGET_SHARE must be a number in (0,1]: %v", err)
	}
	if c.DelegationPollInterval, err = envDur("MSN_HARNESS_DELEGATION_POLL", 5*time.Second); err != nil {
		return nil, err
	}
	if c.DelegationWaitTimeout, err = envDur("MSN_HARNESS_DELEGATION_WAIT_TIMEOUT", 0); err != nil {
		return nil, err
	}
	if m := env("MSN_HARNESS_ALLOWED_MODELS", ""); m != "" {
		c.AllowedModels = strings.Split(m, ",")
	}
	c.DisabledHooks = SplitList(env("MSN_HARNESS_DISABLED_HOOKS", ""))
	naw, err := envDur("MSN_HARNESS_NATIVE_APPROVAL_WAIT", 0)
	if err != nil {
		return nil, err
	}
	c.NativeApprovalWait = naw
	if v := env("MSN_HARNESS_CLAUDE_PRICE", ""); v != "" {
		var in, cached, out float64
		if _, err := fmt.Sscanf(strings.ReplaceAll(v, ",", " "), "%g %g %g", &in, &cached, &out); err != nil {
			return nil, fmt.Errorf("MSN_HARNESS_CLAUDE_PRICE: want \"in,cached_in,out\" USD per 1M tokens: %w", err)
		}
		c.AdapterPrices = map[string]adapters.ModelPrice{"claude-code": {InputPer1M: in, CachedInputPer1M: cached, OutputPer1M: out}}
	}
	for id := range sandbox.Profiles {
		k := "MSN_HARNESS_IMAGE_" + strings.ToUpper(strings.ReplaceAll(string(id), "-", "_"))
		if v := env(k, ""); v != "" {
			img, err := ParseImage(v)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", k, err)
			}
			c.Images[id] = img
		}
	}
	return c, c.Validate()
}

// Validate checks invariants of the configuration.
func (c *Config) Validate() error {
	if c.MaxSessions < 1 {
		return fmt.Errorf("MSN_HARNESS_MAX_SESSIONS must be ≥ 1")
	}
	if _, ok := sandbox.Profiles[c.DefaultProfile]; !ok {
		return fmt.Errorf("unknown default sandbox profile %q", c.DefaultProfile)
	}
	if c.SandboxDriver == "k8s" {
		c.SandboxDriver = "kubernetes"
	}
	switch c.SandboxDriver {
	case "docker", "fake":
	case "kubernetes":
		if c.K8s.Namespace == "" || !k8sNameRe.MatchString(c.K8s.Namespace) {
			return fmt.Errorf("MSN_HARNESS_K8S_NAMESPACE %q is not a valid namespace", c.K8s.Namespace)
		}
		if c.K8s.RuntimeClass != "" && !k8sNameRe.MatchString(c.K8s.RuntimeClass) {
			return fmt.Errorf("MSN_HARNESS_K8S_RUNTIME_CLASS %q is not a valid RuntimeClass name", c.K8s.RuntimeClass)
		}
		if c.K8s.WorkspaceClaim != "" && c.WorkspaceRoot == "" {
			return fmt.Errorf("MSN_HARNESS_K8S_WORKSPACE_PVC needs MSN_HARNESS_WORKSPACE_ROOT (the claim's mount point on the runner)")
		}
		if c.K8s.PodStartTimeout <= 0 {
			return fmt.Errorf("MSN_HARNESS_K8S_POD_START_TIMEOUT must be positive")
		}
	case "local":
		if !c.AllowUnisolated {
			return fmt.Errorf("sandbox driver 'local' provides no isolation: set MSN_HARNESS_ALLOW_UNISOLATED=true (dev only)")
		}
	default:
		return fmt.Errorf("unknown sandbox driver %q", c.SandboxDriver)
	}
	if c.SandboxDriver == "fake" && !c.AllowMock {
		return fmt.Errorf("sandbox driver 'fake' is for tests/dev with MSN_HARNESS_ALLOW_MOCK=true only")
	}
	if c.BrowserQAConcurrency < 1 {
		return fmt.Errorf("MSN_HARNESS_BROWSER_QA_CONCURRENCY must be ≥ 1")
	}
	return nil
}

var k8sNameRe = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)

// SplitList splits a comma separated list, trimming spaces and dropping empty items.
func SplitList(s string) []string {
	var out []string
	for _, x := range strings.Split(s, ",") {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

func hostname() string {
	h, err := os.Hostname()
	if err != nil {
		return "harness-runner"
	}
	return h
}
