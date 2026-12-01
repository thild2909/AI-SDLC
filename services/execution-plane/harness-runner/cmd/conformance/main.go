// Command conformance runs the adapter capability conformance bench (docs/03 §7.1 item 2, docs/06 §10 H3):
// each probe observes a behaviour of the executor and compares it with the declared manifest ⇒ PASS / DRIFT / FAIL.
//
//	conformance                 # offline: mock + recorded Claude Code / Codex streams
//	conformance -adapter codex  # one adapter
//	conformance -live           # real CLIs on this host (dev machines only, no sandbox)
//	conformance -json           # machine-readable report
//
// Exit codes: 0 all conformant · 1 at least one FAIL · 2 drift only.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
)

func main() {
	adapter := flag.String("adapter", "all", "all | mock | claude-code | codex")
	live := flag.Bool("live", false, "run the real vendor CLIs on this host (dev only)")
	asJSON := flag.Bool("json", false, "print JSON")
	timeout := flag.Duration("timeout", 30*time.Second, "per-probe timeout")
	claude := flag.String("claude-bin", "claude", "claude binary")
	codex := flag.String("codex-bin", "codex", "codex binary")
	flag.Parse()

	targets, err := adapters.OfflineTargets(*live, *claude, *codex)
	if err != nil {
		fmt.Fprintln(os.Stderr, "conformance:", err)
		os.Exit(1)
	}
	var sel []adapters.ConformanceTarget
	for _, t := range targets {
		if *adapter == "all" || *adapter == t.Name {
			sel = append(sel, t)
		}
	}
	if len(sel) == 0 {
		fmt.Fprintf(os.Stderr, "conformance: unknown adapter %q\n", *adapter)
		os.Exit(1)
	}
	reps := adapters.RunConformance(context.Background(), sel, *timeout)
	code := 0
	for _, r := range reps {
		if r.Fail > 0 {
			code = 1
		} else if r.Drift > 0 && code == 0 {
			code = 2
		}
	}
	if *asJSON {
		_ = json.NewEncoder(os.Stdout).Encode(reps)
	} else {
		for _, r := range reps {
			fmt.Print(adapters.FormatReport(r))
		}
	}
	os.Exit(code)
}
