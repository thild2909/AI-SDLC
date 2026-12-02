package service

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"google.golang.org/protobuf/types/known/structpb"
)

// ResultHead is one task's sealed result to merge into the work item result.
type ResultHead struct {
	TaskID, PlatformTaskID, Role, HeadCommit string
}

// MergedResult is the work item result in its integration repository.
type MergedResult struct {
	Branch     string   `json:"branch"`
	BaseCommit string   `json:"base_commit"`
	HeadCommit string   `json:"head_commit"`
	Heads      []string `json:"heads"`
	Files      []string `json:"files"`
	Additions  int32    `json:"additions"`
	Deletions  int32    `json:"deletions"`
	Unified    string   `json:"-"`
	Truncated  bool     `json:"truncated"`
	EvidenceID string   `json:"evidence_id,omitempty"`
	// Conflict: the heads cannot be merged (files listed in Reason); nothing was published.
	Conflict bool   `json:"-"`
	Reason   string `json:"-"`
}

// ResultBranch is the work item result branch.
func ResultBranch(workItem string) string { return "refs/heads/wi/" + refPart(workItem) }

const maxResultDiffBytes = 4 << 20

// MergeResult merges the task heads (in order) onto base (empty ⇒ refs/heads/main) in the work item's integration
// repository and points refs/heads/wi/<work item> at the result. Merges run in the bare repository (git merge-tree
// --write-tree) with commit dates pinned to the base commit, so the same heads always give the same commit
// (idempotent). A conflict publishes nothing (Conflict + Reason).
func (m *SCM) MergeResult(ctx context.Context, tenant, workItem, repoRef, base string, heads []ResultHead) (*MergedResult, error) {
	integ, err := m.IntegrationRepo(ctx, tenant, workItem, repoRef)
	if err != nil {
		return nil, err
	}
	if bs := SplitBases(base); len(bs) > 0 {
		base = bs[0]
	}
	if base == "" {
		base = "refs/heads/main"
	}
	baseSHA, err := m.git(ctx, integ, nil, "rev-parse", "--verify", "--quiet", base+"^{commit}")
	if err != nil || baseSHA == "" {
		return nil, herr.New(herr.NotFound, "base %s is not in the integration repository of %s", base, workItem)
	}
	when, _ := m.git(ctx, integ, nil, "show", "-s", "--format=%ct", baseSHA)
	if _, err := strconv.ParseInt(when, 10, 64); err != nil {
		when = "0"
	}
	env := []string{"GIT_AUTHOR_DATE=@" + when + " +0000", "GIT_COMMITTER_DATE=@" + when + " +0000",
		"GIT_AUTHOR_NAME=msn-harness", "GIT_AUTHOR_EMAIL=harness@msn.local", "GIT_COMMITTER_NAME=msn-harness", "GIT_COMMITTER_EMAIL=harness@msn.local"}
	out := &MergedResult{Branch: ResultBranch(workItem), BaseCommit: baseSHA}
	cur := baseSHA
	for _, h := range heads {
		if h.HeadCommit == "" {
			continue
		}
		sha, err := m.git(ctx, integ, nil, "rev-parse", "--verify", "--quiet", h.HeadCommit+"^{commit}")
		if err != nil || sha == "" {
			return nil, herr.New(herr.NotFound, "head %s of task %s is not in the integration repository", h.HeadCommit, h.TaskID)
		}
		out.Heads = append(out.Heads, sha)
		if _, err := m.git(ctx, integ, nil, "merge-base", "--is-ancestor", sha, cur); err == nil {
			continue // already contained
		}
		if _, err := m.git(ctx, integ, nil, "merge-base", "--is-ancestor", cur, sha); err == nil {
			cur = sha // fast-forward
			continue
		}
		tree, err := m.git(ctx, integ, nil, "merge-tree", "--write-tree", "--no-messages", "--name-only", cur, sha)
		if err != nil {
			lines := strings.Split(strings.TrimSpace(tree), "\n")
			files := []string{}
			for _, l := range lines[1:] {
				if l = strings.TrimSpace(l); l != "" {
					files = append(files, l)
				}
			}
			out.Conflict = true
			out.Reason = fmt.Sprintf("task %s conflicts with the results merged before it (files: %s)", firstNonEmpty(h.TaskID, h.PlatformTaskID), strings.Join(files, ", "))
			return out, nil
		}
		tree = strings.SplitN(tree, "\n", 2)[0]
		msg := "msn: merge task " + firstNonEmpty(h.TaskID, h.PlatformTaskID) + " into work item " + workItem
		if cur, err = m.gitEnv(ctx, integ, nil, env, "commit-tree", tree, "-p", cur, "-p", sha, "-m", msg); err != nil {
			return nil, herr.Wrap(herr.UpstreamBroken, err, "result merge commit")
		}
	}
	out.HeadCommit = cur
	if _, err := m.git(ctx, integ, nil, "update-ref", out.Branch, cur); err != nil {
		return nil, herr.Wrap(herr.UpstreamBroken, err, "result branch")
	}
	spec := append([]string{baseSHA, cur, "--"}, append([]string{"."}, sandbox.ExcludePathspecs()...)...)
	unified, err := m.git(ctx, integ, nil, append([]string{"diff", "--no-color", "--no-renames"}, spec...)...)
	if err != nil {
		return nil, herr.Wrap(herr.UpstreamBroken, err, "result diff")
	}
	if unified != "" {
		unified += "\n"
	}
	out.Unified, out.Truncated = capDiff(unified, maxResultDiffBytes)
	num, _ := m.git(ctx, integ, nil, append([]string{"diff", "--numstat", "--no-renames"}, spec...)...)
	for _, l := range strings.Split(num, "\n") {
		f := strings.SplitN(l, "\t", 3)
		if len(f) != 3 {
			continue
		}
		out.Files = append(out.Files, f[2])
		a, _ := strconv.Atoi(f[0]) // "-" for binary files
		d, _ := strconv.Atoi(f[1])
		out.Additions += int32(a)
		out.Deletions += int32(d)
	}
	return out, nil
}

func capDiff(unified string, limit int) (string, bool) {
	if len(unified) <= limit {
		return unified, false
	}
	cut := strings.LastIndex(unified[:limit], "\ndiff --git ")
	if cut < 0 {
		return "", true
	}
	return unified[:cut+1], true
}

// publishedRecord remembers the evidence recorded for a merged head (idempotency across retries of the activity).
func (m *SCM) publishedRecord(tenant, workItem string) string {
	return filepath.Join(m.Root, tenant, "_wi", refPart(workItem)+".result.json")
}

// PublishResult implements HarnessService.PublishResult.
func (s *Service) PublishResult(ctx context.Context, req *harnessv1.PublishResultRequest) (*harnessv1.PublishResultResponse, error) {
	sc := req.GetScope()
	if sc.GetTenantId() == "" || req.GetWorkItemId() == "" {
		return nil, gerr(herr.New(herr.BadInput, "scope.tenant_id and work_item_id are required"))
	}
	scm := s.O.SCM
	if scm == nil || scm.Root == "" {
		return &harnessv1.PublishResultResponse{Reason: "no integration repositories on this runner (SCM not configured)"}, nil
	}
	var heads []ResultHead
	for _, h := range req.GetHeads() {
		heads = append(heads, ResultHead{TaskID: h.GetTaskId(), PlatformTaskID: h.GetPlatformTaskId(), Role: h.GetRole(), HeadCommit: h.GetHeadCommit()})
	}
	if len(heads) == 0 {
		return &harnessv1.PublishResultResponse{Reason: "no task heads to publish"}, nil
	}
	res, err := scm.MergeResult(ctx, sc.GetTenantId(), req.GetWorkItemId(), req.GetRepoRef(), req.GetBaseCommit(), heads)
	if err != nil {
		return nil, gerr(err)
	}
	resp := &harnessv1.PublishResultResponse{Branch: res.Branch, BaseCommit: res.BaseCommit, HeadCommit: res.HeadCommit, Files: res.Files,
		Additions: res.Additions, Deletions: res.Deletions}
	if res.Conflict {
		resp.Reason = res.Reason
		return resp, nil
	}
	if res.HeadCommit == res.BaseCommit || len(res.Files) == 0 {
		resp.Published, resp.Reason = true, "no changes against the base"
		resp.PushSkippedReason = "no changes against the base"
		return resp, nil
	}
	// result push (opt-in, cloned repositories only): best effort and idempotent, before the evidence so a retried
	// publish (evidence service down) pushes the same head again harmlessly
	push := scm.PushResult(ctx, sc.GetTenantId(), req.GetWorkItemId(), req.GetRepoRef(), res.HeadCommit)
	resp.PushedBranch, resp.PushRemote, resp.PushError, resp.DefaultBranch, resp.PushSkippedReason = push.Branch, push.Remote, push.Error, push.DefaultBranch, push.Skipped
	// idempotent: the same merged head was already recorded
	recPath := scm.publishedRecord(sc.GetTenantId(), req.GetWorkItemId())
	if b, err := os.ReadFile(recPath); err == nil {
		var prev MergedResult
		if json.Unmarshal(b, &prev) == nil && prev.HeadCommit == res.HeadCommit && prev.EvidenceID != "" {
			resp.Published, resp.EvidenceId = true, prev.EvidenceID
			return resp, nil
		}
	}
	ev := s.Svc.Evidence
	if ev == nil {
		resp.Published, resp.Reason = true, "evidence service not configured: result branch published without evidence"
		return resp, nil
	}
	payload := map[string]any{"kind": "workspace_diff", "produced_by": "harness", "harness_version": s.O.HarnessVersion, "work_item_id": req.GetWorkItemId(),
		"session_id": "publish", "at": s.Now().UTC().Format(time.RFC3339Nano),
		"data": map[string]any{"unified_diff": res.Unified, "head_commit": res.HeadCommit, "base_commit": res.BaseCommit, "branch": res.Branch,
			"changed_files": res.Files, "truncated": res.Truncated, "additions": res.Additions, "deletions": res.Deletions, "title": req.GetTitle(),
			"heads": res.Heads}}
	st, err := toStructAny(payload)
	if err != nil {
		return nil, gerr(herr.Wrap(herr.Internal, err, "evidence payload"))
	}
	ref, err := ev.Record(ctx, &platformv1.RecordEvidenceRequest{Scope: &commonv1.TenantScope{TenantId: sc.GetTenantId(), ProjectId: sc.GetProjectId(), Principal: "system:harness"}, Evidence: st})
	if err != nil {
		return nil, gerr(herr.Wrap(herr.UpstreamTransient, err, "record result evidence"))
	}
	resp.Published, resp.EvidenceId = true, ref.GetEvidenceId()
	res.EvidenceID = ref.GetEvidenceId()
	if b, err := json.Marshal(res); err == nil {
		_ = os.WriteFile(recPath, b, 0o640)
	}
	return resp, nil
}

func toStructAny(v map[string]any) (*structpb.Struct, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return structpb.NewStruct(m)
}

// ResultBundleHandler serves GET /v1/results/{tenant}/{work_item}.bundle: a git bundle of the work item result
// branch (refs/heads/wi/<id>). token != "" ⇒ `Authorization: Bearer <token>` is required.
func (s *Service) ResultBundleHandler(token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if token != "" {
			got, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		rest := strings.TrimPrefix(r.URL.Path, "/v1/results/")
		tenant, file, ok := strings.Cut(rest, "/")
		wi, isBundle := strings.CutSuffix(file, ".bundle")
		if !ok || !isBundle || tenant == "" || wi == "" || refPart(tenant) != tenant || strings.Contains(wi, "/") {
			http.Error(w, "want /v1/results/{tenant}/{work_item}.bundle", http.StatusBadRequest)
			return
		}
		scm := s.O.SCM
		if scm == nil || scm.Root == "" {
			http.Error(w, "no integration repositories on this runner", http.StatusNotFound)
			return
		}
		integ := filepath.Join(scm.Root, tenant, "_wi", refPart(wi)+".git")
		branch := ResultBranch(wi)
		if _, err := os.Stat(filepath.Join(integ, "HEAD")); err != nil {
			http.Error(w, "unknown work item", http.StatusNotFound)
			return
		}
		if _, err := scm.git(r.Context(), integ, nil, "rev-parse", "--verify", "--quiet", branch); err != nil {
			http.Error(w, "work item result not published", http.StatusNotFound)
			return
		}
		bin := scm.GitBin
		if bin == "" {
			bin = "git"
		}
		var buf, errb bytes.Buffer
		cmd := exec.CommandContext(r.Context(), bin, "-c", "safe.directory=*", "-C", integ, "bundle", "create", "-", branch)
		cmd.Stdout, cmd.Stderr = &buf, &errb
		if err := cmd.Run(); err != nil {
			http.Error(w, "bundle failed: "+strings.TrimSpace(errb.String()), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/x-git-bundle")
		w.Header().Set("Content-Disposition", `attachment; filename="`+refPart(wi)+`.bundle"`)
		_, _ = w.Write(buf.Bytes())
	})
}
