package service

import (
	"testing"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
)

func TestBenchControls(t *testing.T) {
	pin, mode, err := benchControls(&harnessv1.StartTaskRequest{ModelPin: &harnessv1.ModelPin{Tier: "frontier", Model: "m1"}, MemoryMode: harnessv1.MemoryMode_MEMORY_MODE_SHADOW})
	if err != nil || pin == nil || pin.Tier != router.Frontier || pin.Model != "m1" || mode != loop.MemoryShadow {
		t.Fatalf("%+v %q %v", pin, mode, err)
	}
	if pin, mode, _ := benchControls(&harnessv1.StartTaskRequest{ModelPin: &harnessv1.ModelPin{Adapter: "mock"}, MemoryMode: harnessv1.MemoryMode_MEMORY_MODE_OFF}); pin != nil || mode != loop.MemoryOff {
		t.Fatalf("adapter-only pin is no routing pin: %+v %q", pin, mode)
	}
	if pin, mode, _ := benchControls(&harnessv1.StartTaskRequest{}); pin != nil || mode != "" {
		t.Fatal("unset ⇒ normal")
	}
	if _, _, err := benchControls(&harnessv1.StartTaskRequest{ModelPin: &harnessv1.ModelPin{Tier: "ultra"}}); herr.CodeOf(err) != herr.BadInput {
		t.Fatalf("bad tier: %v", err)
	}
}
