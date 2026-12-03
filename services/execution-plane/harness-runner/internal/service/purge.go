package service

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// PurgeRequest: everything this runner keeps for the given tasks / work items of one tenant (project deletion).
type PurgeRequest struct {
	TenantID    string   `json:"tenantId"`
	TaskIDs     []string `json:"taskIds"`
	WorkItemIDs []string `json:"workItemIds"`
}

// PurgeResult reports what was removed (idempotent: a second call removes nothing and succeeds).
type PurgeResult struct {
	Containers   int      `json:"containers"`
	Workspaces   int      `json:"workspaces"`
	Integrations int      `json:"integrations"`
	Errors       []string `json:"errors,omitempty"`
}

// safeID: one path segment, never "." / ".." / a separator (ids are used as directory names).
func safeID(s string) bool {
	return s != "" && s != "." && s != ".." && len(s) <= 200 && !strings.ContainsAny(s, `/\`+"\x00")
}

// within reports whether p is strictly inside root (after cleaning).
func within(root, p string) bool {
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(p))
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func removeTree(root, p string) (bool, error) {
	if root == "" || !within(root, p) {
		return false, fmt.Errorf("refusing to remove %q outside %q", p, root)
	}
	if _, err := os.Lstat(p); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return true, os.RemoveAll(p)
}

// Purge cancels the tenant's live sessions of these tasks, removes their sandboxes (tracked or orphaned), task
// workspaces (`<root>/<tenant>/<task>`: the clone + generated code) and the work items' integration repositories and
// publish records (`<scm root>/<tenant>/_wi/<wi>.git`, `.result.json`).
func (s *Service) Purge(ctx context.Context, req PurgeRequest) (PurgeResult, error) {
	var out PurgeResult
	if !safeID(req.TenantID) || refPart(req.TenantID) != req.TenantID {
		return out, fmt.Errorf("invalid tenant")
	}
	for _, id := range append(append([]string{}, req.TaskIDs...), req.WorkItemIDs...) {
		if !safeID(id) {
			return out, fmt.Errorf("invalid id %q", id)
		}
	}
	tasks := map[string]bool{}
	for _, t := range req.TaskIDs {
		tasks[t] = true
	}
	// 1. stop live sessions of these tasks (their sandboxes are destroyed by the terminal transition)
	s.mu.Lock()
	var live []string
	for id, r := range s.sessions {
		if r.tenant == req.TenantID && tasks[r.task] {
			live = append(live, id)
		}
	}
	s.mu.Unlock()
	for _, id := range live {
		ref := &harnessv1.SessionRef{TenantId: req.TenantID, SessionId: id}
		if _, err := s.Cancel(ctx, &harnessv1.CancelRequest{Session: ref, Cause: "project deleted", Actor: "system:project-purge"}); err != nil {
			out.Errors = append(out.Errors, fmt.Sprintf("cancel %s: %v", id, err))
		}
	}
	// 2. sandboxes, including orphans of a previous runner process
	if p, ok := s.sandboxPurger(); ok {
		for _, t := range req.TaskIDs {
			n, err := p.PurgeTask(ctx, req.TenantID, t)
			out.Containers += n
			if err != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("sandbox %s: %v", t, err))
			}
		}
	}
	// 3. task workspaces
	if root := s.O.WorkspaceRoot; root != "" {
		for _, t := range req.TaskIDs {
			ok, err := removeTree(root, filepath.Join(root, req.TenantID, t))
			if err != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("workspace %s: %v", t, err))
			} else if ok {
				out.Workspaces++
			}
		}
	}
	// 4. integration repositories + publish records
	if scm := s.O.SCM; scm != nil && scm.Root != "" {
		for _, wi := range req.WorkItemIDs {
			part := refPart(wi)
			if part == "" {
				continue
			}
			base := filepath.Join(scm.Root, req.TenantID, "_wi", part)
			ok, err := removeTree(scm.Root, base+".git")
			if err != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("integration %s: %v", wi, err))
			} else if ok {
				out.Integrations++
			}
			if _, err := removeTree(scm.Root, base+".result.json"); err != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("result record %s: %v", wi, err))
			}
		}
	}
	return out, nil
}

// PurgeHandler serves POST /v1/purge (bearer MSN_GRPC_TOKEN, like /v1/results).
func (s *Service) PurgeHandler(token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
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
		var req PurgeRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&req); err != nil {
			http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		res, err := s.Purge(ctx, req)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(res)
	})
}

func (s *Service) sandboxPurger() (sandbox.TaskPurger, bool) {
	if s.Sandbox == nil {
		return nil, false
	}
	p, ok := s.Sandbox.Driver().(sandbox.TaskPurger)
	return p, ok
}
