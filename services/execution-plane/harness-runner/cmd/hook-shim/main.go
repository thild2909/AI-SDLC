// Command hook-shim is the Claude Code hook shim baked into sandbox images. Claude Code runs it for every hook
// event (`hook-shim PreToolUse` …) with the hook JSON on stdin; it forwards the event to the harness hook endpoint
// and maps the decision back to Claude Code (exit code / stdout JSON / stderr). Vendor hooks are only shims: all
// decisions are taken centrally (policy engine + guard + harness hooks).
//
// Fail-closed: PreToolUse, Stop, SubagentStop, UserPromptSubmit, PreCompact and SessionStart are blocked on any
// failure (missing env, transport error, invalid response, oversized input).
//
// Environment (set by the harness inside the sandbox): MSN_HOOK_ENDPOINT, MSN_HOOK_TOKEN, MSN_HARNESS_SESSION_ID,
// optional MSN_HOOK_TIMEOUT (default 8s).
//
//	hook-shim --print-settings [-profile standard] [-command /opt/msn/bin/hook-shim]
//	    prints the `hooks` object for .claude/settings.json (managed settings in the image).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
)

func main() {
	printSettings := flag.Bool("print-settings", false, "print .claude/settings.json hooks and exit")
	profile := flag.String("profile", "standard", "minimal | standard | strict (with --print-settings)")
	command := flag.String("command", "/opt/msn/bin/hook-shim", "shim path inside the image (with --print-settings)")
	preToolTimeout := flag.Int("pre-tool-timeout", 0, "PreToolUse hook timeout in seconds (with --print-settings; approvals may be awaited inline)")
	flag.Parse()
	if *printSettings {
		s, err := hooks.GenerateClaudeSettings(hooks.SettingsOptions{ShimCommand: *command, Events: hooks.ClaudeEventsForProfile(hooks.Profile(*profile)), PreToolUseTimeoutSec: *preToolTimeout})
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"hooks": s})
		return
	}
	event := flag.Arg(0)
	timeout := 8 * time.Second
	if v := os.Getenv("MSN_HOOK_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			timeout = d
		}
	}
	out := hooks.RunShim(context.Background(), event, os.Stdin, hooks.ShimEnv{Endpoint: os.Getenv("MSN_HOOK_ENDPOINT"), Token: os.Getenv("MSN_HOOK_TOKEN"),
		SessionID: os.Getenv("MSN_HARNESS_SESSION_ID"), Timeout: timeout}, nil)
	if out.Stdout != "" {
		fmt.Fprintln(os.Stdout, out.Stdout)
	}
	if out.Stderr != "" {
		fmt.Fprintln(os.Stderr, out.Stderr)
	}
	os.Exit(out.ExitCode)
}
