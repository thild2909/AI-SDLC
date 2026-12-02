// Package sandbox is the Sandbox Manager (docs/03 §8.2, docs/04 §5): create → attest → exec → destroy, with
// drivers for Docker (Engine API, hardened container), Kubernetes (one hardened Pod per sandbox on a RuntimeClass:
// kata / kata-fc microVM, gVisor), a local unisolated dev driver
// (explicit flag only) and a FakeDriver for tests.
//
// Invariant (H2): no attested sandbox ⇒ no execution. Manager.Exec re-verifies the attestation on every call.
package sandbox

import (
	"context"
	"io"
	"time"
)

// ProfileID names a sandbox profile (docs/04 §5.2).
type ProfileID string

const (
	ReadonlyAnalysis ProfileID = "readonly-analysis"
	DevBuild         ProfileID = "dev-build"
	BrowserQA        ProfileID = "browser-qa"
	DeployRunner     ProfileID = "deploy-runner"
)

// Isolation actually provided by a driver.
type Isolation string

const (
	IsolationMicroVM   Isolation = "microvm"
	IsolationContainer Isolation = "container"
	IsolationNone      Isolation = "none"
)

var isoRank = map[Isolation]int{IsolationNone: 0, IsolationContainer: 1, IsolationMicroVM: 2}

// Profile is a sandbox profile (typed code, not configuration).
type Profile struct {
	ID                    ProfileID     `json:"id"`
	Version               int           `json:"version"`
	Description           string        `json:"description"`
	NetworkMode           string        `json:"network_mode"` // none | proxy
	Egress                []string      `json:"egress"`
	CPUs                  float64       `json:"cpus"`
	MemoryMB              int64         `json:"memory_mb"`
	DiskMB                int64         `json:"disk_mb"`
	Pids                  int64         `json:"pids"`
	TTL                   time.Duration `json:"ttl"`
	SideEffects           []string      `json:"side_effects"`
	ReadOnlyWorkspace     bool          `json:"read_only_workspace"`
	RequiresApprovalToken bool          `json:"requires_approval_token"`
	MinIsolation          Isolation     `json:"min_isolation"`
	EnvAllowlist          []string      `json:"env_allowlist"`
}

// ImageRef is an image pinned by digest.
type ImageRef struct {
	Ref    string `json:"ref"`
	Digest string `json:"digest"` // sha256:<64 hex>
}

// Pinned returns "ref@digest".
func (i ImageRef) Pinned() string { return i.Ref + "@" + i.Digest }

// Spec requests a sandbox.
type Spec struct {
	TenantID         string
	TaskID           string
	ProfileID        ProfileID
	Image            ImageRef
	PolicyBundleHash string
	Env              map[string]string
	WorkspacePath    string
	EgressVars       map[string]string
	ApprovalToken    string
	ProxyURL         string
	// Credentials are secrets the sandbox may use without seeing them (placeholders + egress proxy substitution).
	Credentials []CredentialGrant
}

// ExecOptions for a command inside the sandbox. When Stdout/Stderr writers are set, output streams to them;
// otherwise it is buffered into ExecResult.
type ExecOptions struct {
	Cwd     string
	Env     map[string]string
	Stdin   io.Reader
	Stdout  io.Writer
	Stderr  io.Writer
	Timeout time.Duration
}

// ExecResult of a command.
type ExecResult struct {
	ExitCode int
	TimedOut bool
	Killed   bool
	Stdout   string
	Stderr   string
}

// DriverCreateRequest is what a driver needs to create the isolation boundary.
type DriverCreateRequest struct {
	SandboxID string
	TenantID  string
	TaskID    string
	Profile   Profile
	Image     ImageRef
	Env       map[string]string
	// HarnessEnv is harness-owned env set after the profile allowlist (credential placeholders only — never secrets).
	HarnessEnv    map[string]string
	WorkspacePath string
	ProxyURL      string
}

// Driver creates and runs sandboxes.
type Driver interface {
	Name() string
	Isolation() Isolation
	// Kernel returns the kernel/runtime identity included in the attestation.
	Kernel(ctx context.Context) string
	Create(ctx context.Context, req DriverCreateRequest) (driverRef string, err error)
	Exec(ctx context.Context, driverRef string, argv []string, opts ExecOptions) (ExecResult, error)
	Destroy(ctx context.Context, driverRef string) error
}

// RuntimeObservation is the isolation runtime actually backing one sandbox, as observed after creation.
type RuntimeObservation struct {
	Isolation Isolation
	// Kernel identity bound into the attestation (runtime class handler, node kernel, container runtime).
	Kernel string
}

// RuntimeObserver is implemented by drivers that can observe the runtime of a created sandbox (Kubernetes: the
// pod's RuntimeClass handler and node). The Manager attests the observation instead of the driver's configured
// isolation, and refuses to attest when observation fails or falls short of the profile minimum.
type RuntimeObserver interface {
	ObserveRuntime(ctx context.Context, driverRef string) (RuntimeObservation, error)
}

// Status of a sandbox.
type Status string

const (
	StatusCreated   Status = "created"
	StatusAttested  Status = "attested"
	StatusDestroyed Status = "destroyed"
)

// Sandbox is a created sandbox.
type Sandbox struct {
	SandboxID        string
	TenantID         string
	TaskID           string
	Profile          Profile
	ProfileHash      string
	Image            ImageRef
	PolicyBundleHash string
	Driver           string
	DriverRef        string
	Isolation        Isolation
	EgressRules      []string
	// EgressEnforced: the rules are registered with the per-sandbox egress proxy (deny by default).
	EgressEnforced bool
	// Credentials: env var → credential placeholder (the secret itself never enters the sandbox).
	Credentials map[string]string
	// EgressSummary: proxy decisions reported when the sandbox was destroyed (nil when not enforced).
	EgressSummary *EgressSummary
	Status        Status
	CreatedAt     time.Time
	ExpiresAt     time.Time
	Attestation   *Attestation
}
