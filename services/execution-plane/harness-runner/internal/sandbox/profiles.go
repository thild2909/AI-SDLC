package sandbox

import (
	"fmt"
	"regexp"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
)

var baseEnv = []string{"LANG", "LC_ALL", "TZ", "CI", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"}

func withBase(extra ...string) []string { return append(append([]string{}, baseEnv...), extra...) }

// Profiles per docs/04 §5.2.
var Profiles = map[ProfileID]Profile{
	ReadonlyAnalysis: {
		ID: ReadonlyAnalysis, Version: 1, Description: "SE0 analysis/review: read-only worktree, egress only to SCM API via proxy",
		NetworkMode: "proxy", Egress: []string{"GET api.github.com/repos/{org}/**", "GET gitlab.com/api/v4/projects/**"},
		CPUs: 1, MemoryMB: 2048, DiskMB: 4096, Pids: 256, TTL: 30 * time.Minute, SideEffects: []string{"SE0"},
		ReadOnlyWorkspace: true, MinIsolation: IsolationContainer, EnvAllowlist: withBase(),
	},
	DevBuild: {
		ID: DevBuild, Version: 1, Description: "SE1–SE2 code/test: SCM + package mirror + model relay",
		NetworkMode: "proxy", Egress: []string{"GET,POST api.github.com/repos/{org}/**", "GET,POST github.com/{org}/**", "GET registry.mirror.msn.internal/**", "POST model-relay.msn.internal/v1/messages"},
		CPUs: 4, MemoryMB: 8192, DiskMB: 20480, Pids: 1024, TTL: 4 * time.Hour, SideEffects: []string{"SE1", "SE2"},
		ReadOnlyWorkspace: false, MinIsolation: IsolationMicroVM, EnvAllowlist: withBase("NODE_ENV", "GOFLAGS", "PIP_INDEX_URL", "NPM_CONFIG_REGISTRY"),
	},
	BrowserQA: {
		ID: BrowserQA, Version: 1, Description: "Visual QA: headless browser against an allowlisted preview environment",
		NetworkMode: "proxy", Egress: []string{"GET,POST {previewHost}/**"},
		CPUs: 2, MemoryMB: 4096, DiskMB: 8192, Pids: 512, TTL: time.Hour, SideEffects: []string{"SE0", "SE1"},
		ReadOnlyWorkspace: true, MinIsolation: IsolationMicroVM, EnvAllowlist: withBase("PLAYWRIGHT_BROWSERS_PATH"),
	},
	DeployRunner: {
		ID: DeployRunner, Version: 1, Description: "SE3–SE4 deploy: cloud API via scoped STS role; only with an approval token",
		NetworkMode: "proxy", Egress: []string{"GET,POST,PUT,PATCH,DELETE {cloudApiHost}/**"},
		CPUs: 2, MemoryMB: 4096, DiskMB: 8192, Pids: 512, TTL: time.Hour, SideEffects: []string{"SE3", "SE4"},
		ReadOnlyWorkspace: true, RequiresApprovalToken: true, MinIsolation: IsolationMicroVM, EnvAllowlist: withBase(),
	},
}

// GetProfile returns a profile or an error.
func GetProfile(id ProfileID) (Profile, error) {
	p, ok := Profiles[id]
	if !ok {
		return Profile{}, fmt.Errorf("unknown sandbox profile %q", id)
	}
	return p, nil
}

// ProfileHash is sha256 of the canonical profile.
func ProfileHash(p Profile) string { return canon.MustHash(p) }

var (
	varRe     = regexp.MustCompile(`\{([a-zA-Z][a-zA-Z0-9_]*)\}`)
	safeVarRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

// BindEgressRules substitutes {vars}. Unbound or unsafe values are errors (never widen to wildcard).
func BindEgressRules(rules []string, vars map[string]string) ([]string, error) {
	out := make([]string, 0, len(rules))
	for _, r := range rules {
		var err error
		b := varRe.ReplaceAllStringFunc(r, func(m string) string {
			name := m[1 : len(m)-1]
			v, ok := vars[name]
			if !ok {
				err = fmt.Errorf("egress rule %q references unbound variable {%s}", r, name)
				return m
			}
			if !safeVarRe.MatchString(v) {
				err = fmt.Errorf("egress variable %s has unsafe value", name)
				return m
			}
			return v
		})
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}

// FilterEnv applies a deny-by-default allowlist.
func FilterEnv(env map[string]string, allow []string) map[string]string {
	a := map[string]bool{}
	for _, k := range allow {
		a[k] = true
	}
	out := map[string]string{}
	for k, v := range env {
		if a[k] {
			out[k] = v
		}
	}
	return out
}
