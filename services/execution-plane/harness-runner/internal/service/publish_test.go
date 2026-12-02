package service

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
)

func sealTasks(t *testing.T, m *SCM, wi string, files map[string]map[string]string) map[string]string {
	t.Helper()
	ctx := context.Background()
	heads := map[string]string{}
	for task, fs := range files {
		ws := filepath.Join(m.Root, "acme", task)
		if _, err := m.Prepare(ctx, ws, "acme", wi, "", ""); err != nil {
			t.Fatal(err)
		}
		for name, c := range fs {
			write(t, ws, name, c)
		}
		h, err := m.Seal(ctx, ws, "acme", wi, task)
		if err != nil {
			t.Fatal(err)
		}
		heads[task] = h
	}
	return heads
}

func TestSCMMergeResultIdempotentAndExcludesHarnessMeta(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	m := &SCM{Root: t.TempDir()}
	heads := sealTasks(t, m, "wi-1", map[string]map[string]string{
		"T-a": {"src/a.ts": "export const a = 1\n", ".msn/checks/T-a.json": `{"unit":"npm test"}`},
		"T-b": {"src/b.ts": "export const b = 2\nexport const c = 3\n"},
	})
	in := []ResultHead{{TaskID: "T-a", HeadCommit: heads["T-a"]}, {TaskID: "T-b", HeadCommit: heads["T-b"]}}
	r1, err := m.MergeResult(ctx, "acme", "wi-1", "", "", in)
	if err != nil || r1.Conflict {
		t.Fatalf("%v %+v", err, r1)
	}
	if strings.Join(r1.Files, ",") != "src/a.ts,src/b.ts" || r1.Additions != 3 || r1.Deletions != 0 || r1.Branch != "refs/heads/wi/wi-1" {
		t.Fatalf("result %+v", r1)
	}
	if !strings.Contains(r1.Unified, "+export const b = 2") || strings.Contains(r1.Unified, ".msn/") {
		t.Fatalf("diff:\n%s", r1.Unified)
	}
	r2, err := m.MergeResult(ctx, "acme", "wi-1", "", "", in)
	if err != nil || r2.HeadCommit != r1.HeadCommit {
		t.Fatalf("same heads must give the same result commit: %v %s != %s", err, r2.HeadCommit, r1.HeadCommit)
	}
}

func TestSCMMergeResultConflictPublishesNothing(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	m := &SCM{Root: t.TempDir()}
	heads := sealTasks(t, m, "wi", map[string]map[string]string{"T-1": {"src/same.ts": "one\n"}, "T-2": {"src/same.ts": "two\n"}})
	r, err := m.MergeResult(ctx, "acme", "wi", "", "", []ResultHead{{TaskID: "T-1", HeadCommit: heads["T-1"]}, {TaskID: "T-2", HeadCommit: heads["T-2"]}})
	if err != nil || !r.Conflict || !strings.Contains(r.Reason, "src/same.ts") || !strings.Contains(r.Reason, "T-2") {
		t.Fatalf("%v %+v", err, r)
	}
}

func TestPublishResultRecordsWorkItemDiffOnce(t *testing.T) {
	needGit(t)
	m := &SCM{Root: t.TempDir()}
	heads := sealTasks(t, m, "wi-9", map[string]map[string]string{"T-a": {"src/a.ts": "x\n"}})
	ev := &clients.FakeEvidence{}
	s := &Service{O: Options{SCM: m}, Svc: &clients.Set{Evidence: ev}}
	s.Now = time.Now
	req := &harnessv1.PublishResultRequest{Scope: &commonv1.TenantScope{TenantId: "acme", ProjectId: "p"}, WorkItemId: "wi-9", Title: "Login",
		Heads: []*harnessv1.ResultHead{{TaskId: "T-a", HeadCommit: heads["T-a"]}}}
	r1, err := s.PublishResult(context.Background(), req)
	if err != nil || !r1.Published || r1.EvidenceId == "" || len(r1.Files) != 1 {
		t.Fatalf("%v %+v", err, r1)
	}
	r2, err := s.PublishResult(context.Background(), req)
	if err != nil || r2.EvidenceId != r1.EvidenceId || len(ev.Records) != 1 {
		t.Fatalf("publishing the same heads again must reuse the evidence: %v %+v records=%d", err, r2, len(ev.Records))
	}
	rec := ev.Records[0].AsMap()
	if rec["kind"] != "workspace_diff" || rec["work_item_id"] != "wi-9" || rec["task_id"] != nil {
		t.Fatalf("evidence %v", rec)
	}
	// bundle download of the result branch
	srv := httptest.NewServer(s.ResultBundleHandler("tok"))
	defer srv.Close()
	get := func(path, tok string) int {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if c := get("/v1/results/acme/wi-9.bundle", ""); c != 401 {
		t.Fatalf("unauthenticated bundle: %d", c)
	}
	if c := get("/v1/results/acme/wi-9.bundle", "tok"); c != 200 {
		t.Fatalf("bundle: %d", c)
	}
	if c := get("/v1/results/acme/wi-unknown.bundle", "tok"); c != 404 {
		t.Fatalf("unknown work item: %d", c)
	}
}
