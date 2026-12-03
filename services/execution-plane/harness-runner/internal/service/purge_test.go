package service

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func mk(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(p, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p, "f"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
}

func TestPurgeRemovesWorkspacesAndIntegrationRepos(t *testing.T) {
	root := t.TempDir()
	mk(t, filepath.Join(root, "t1", "task_a"))
	mk(t, filepath.Join(root, "t1", "task_keep"))
	mk(t, filepath.Join(root, "t2", "task_a")) // other tenant, same task id
	mk(t, filepath.Join(root, "t1", "_wi", "wi_1.git"))
	if err := os.WriteFile(filepath.Join(root, "t1", "_wi", "wi_1.result.json"), []byte("{}"), 0o640); err != nil {
		t.Fatal(err)
	}
	s := &Service{O: Options{WorkspaceRoot: root, SCM: &SCM{Root: root}}, sessions: map[string]*rec{}}
	res, err := s.Purge(context.Background(), PurgeRequest{TenantID: "t1", TaskIDs: []string{"task_a", "task_missing"}, WorkItemIDs: []string{"wi_1"}})
	if err != nil || len(res.Errors) > 0 {
		t.Fatalf("purge: %v %v", err, res.Errors)
	}
	if res.Workspaces != 1 || res.Integrations != 1 {
		t.Fatalf("counts %+v", res)
	}
	for _, gone := range []string{"t1/task_a", "t1/_wi/wi_1.git", "t1/_wi/wi_1.result.json"} {
		if _, err := os.Stat(filepath.Join(root, gone)); !os.IsNotExist(err) {
			t.Fatalf("%s still exists", gone)
		}
	}
	for _, kept := range []string{"t1/task_keep", "t2/task_a"} {
		if _, err := os.Stat(filepath.Join(root, kept)); err != nil {
			t.Fatalf("%s removed: %v", kept, err)
		}
	}
	// idempotent
	if res, err := s.Purge(context.Background(), PurgeRequest{TenantID: "t1", TaskIDs: []string{"task_a"}, WorkItemIDs: []string{"wi_1"}}); err != nil || res.Workspaces != 0 {
		t.Fatalf("second purge: %+v %v", res, err)
	}
}

func TestPurgeRejectsPathTraversal(t *testing.T) {
	root := t.TempDir()
	s := &Service{O: Options{WorkspaceRoot: root}, sessions: map[string]*rec{}}
	for _, req := range []PurgeRequest{
		{TenantID: "..", TaskIDs: []string{"x"}},
		{TenantID: "t1", TaskIDs: []string{".."}},
		{TenantID: "t1", TaskIDs: []string{"a/../../etc"}},
		{TenantID: "t1", WorkItemIDs: []string{`..\x`}},
		{TenantID: "a/b"},
	} {
		if _, err := s.Purge(context.Background(), req); err == nil {
			t.Fatalf("accepted %+v", req)
		}
	}
	if within(root, root) || within(root, filepath.Join(root, "..")) || !within(root, filepath.Join(root, "a")) {
		t.Fatal("within")
	}
}
