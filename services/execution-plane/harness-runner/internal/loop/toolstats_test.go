package loop

import "testing"

// Tool experience aggregation sent with CaptureTaskEnd (msn_ai tool-experience@1 / success-pattern@1).
func TestToolStatsEpisode(t *testing.T) {
	st := &LoopState{}
	st.noteTool("fs.write", "ok", "", "src/a.ts")
	st.noteTool("fs.write", "ok", "", "src/a.ts") // same path counted once
	st.noteTool("scm.search", "error", "UNAVAILABLE", "")
	st.noteTool("scm.search", "ok", "", "")
	st.noteTool("deploy.run", "denied", "POLICY_DENY", "")
	st.noteTool("", "ok", "", "x") // ignored

	if len(st.TouchedPaths) != 1 || st.TouchedPaths[0] != "src/a.ts" {
		t.Fatalf("touched paths = %v", st.TouchedPaths)
	}
	ep := st.toolCallsEpisode()
	if len(ep) != 3 {
		t.Fatalf("want 3 capabilities, got %d", len(ep))
	}
	byCap := map[string]map[string]any{}
	for _, e := range ep {
		m := e.(map[string]any)
		byCap[m["capability"].(string)] = m
	}
	if byCap["deploy.run"]["status"] != "denied" || byCap["deploy.run"]["denied"] != true {
		t.Fatalf("deploy.run = %v", byCap["deploy.run"])
	}
	if byCap["scm.search"]["status"] != "error" || byCap["scm.search"]["error_code"] != "UNAVAILABLE" || byCap["scm.search"]["retries"] != 1 {
		t.Fatalf("scm.search = %v", byCap["scm.search"])
	}
	if byCap["fs.write"]["status"] != "ok" || byCap["fs.write"]["ok"] != true {
		t.Fatalf("fs.write = %v", byCap["fs.write"])
	}
	if ep[0].(map[string]any)["capability"] != "deploy.run" { // sorted
		t.Fatalf("not sorted: %v", ep)
	}
}
