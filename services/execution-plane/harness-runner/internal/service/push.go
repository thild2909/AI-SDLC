package service

import (
	"context"
	"net/url"
	"strings"
)

// DefaultResultPushPrefix is the pushed result branch prefix (msn/wi-<work item>).
const DefaultResultPushPrefix = "msn/wi-"

// PushOutcome is the result of pushing a work item result to the remote of its integration repository.
type PushOutcome struct {
	Branch        string // pushed branch (no refs/heads/), empty ⇒ not pushed
	Remote        string // remote URL without credentials
	DefaultBranch string // the remote's default branch (HEAD of the bare clone)
	Error         string // the push was attempted and failed
	Skipped       string // the push was not attempted (why)
}

// PushBranch is the remote branch a work item result is pushed to.
func (m *SCM) PushBranch(workItem string) string {
	p := m.PushPrefix
	if p == "" {
		p = DefaultResultPushPrefix
	}
	return p + refPart(workItem)
}

// redactRemote strips credentials (userinfo) from a remote URL; scp-like (git@host:o/r) and local paths stay as is.
func redactRemote(remote string) string {
	u, err := url.Parse(remote)
	if err != nil || u.Scheme == "" || u.Host == "" || u.User == nil {
		return remote
	}
	u.User = nil
	return u.String()
}

// PushResult force-pushes head to <origin>:refs/heads/<PushBranch(workItem)> when pushing is enabled and the work
// item's integration repository was cloned from a remote (Checkout). The branch belongs to the platform: a re-publish
// after re-planning moves it to the new result (force), and pushing the same head again is a no-op (idempotent).
// Never returns an error: a failed push is reported in Error and must not fail publishing.
func (m *SCM) PushResult(ctx context.Context, tenant, workItem, repoRef, head string) PushOutcome {
	if !m.Push {
		return PushOutcome{Skipped: "result push disabled (MSN_HARNESS_RESULT_PUSH)"}
	}
	if !m.Checkout || repoRef == "" {
		return PushOutcome{Skipped: "integration repository was not cloned from a remote (no repo_ref / MSN_HARNESS_SCM_CHECKOUT off)"}
	}
	integ, err := m.IntegrationRepo(ctx, tenant, workItem, repoRef)
	if err != nil {
		return PushOutcome{Error: err.Error()}
	}
	remote, err := m.git(ctx, integ, nil, "config", "--get", "remote.origin.url")
	if err != nil || remote == "" {
		return PushOutcome{Skipped: "integration repository has no origin remote"}
	}
	if strings.HasSuffix(strings.ToLower(remote), ".bundle") {
		return PushOutcome{Skipped: "integration repository was cloned from a fixture bundle"}
	}
	out := PushOutcome{Remote: redactRemote(remote)}
	if def, err := m.git(ctx, integ, nil, "symbolic-ref", "--short", "HEAD"); err == nil {
		out.DefaultBranch = strings.TrimPrefix(def, "heads/")
	}
	branch := m.PushBranch(workItem)
	if _, err := m.git(ctx, integ, nil, "push", "--quiet", "--no-verify", "origin", "+"+head+":refs/heads/"+branch); err != nil {
		out.Error = strings.ReplaceAll(err.Error(), remote, out.Remote) // never echo credentials embedded in the URL
		return out
	}
	out.Branch = branch
	return out
}
