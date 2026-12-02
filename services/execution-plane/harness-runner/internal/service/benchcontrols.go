package service

import (
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
)

// benchControls maps StartTaskRequest.model_pin / memory_mode (benchmark model comparison + memory ablation) onto the
// loop: a pin with neither tier nor model is no pin; an unknown tier is BAD_INPUT (never silently routed normally).
func benchControls(req *harnessv1.StartTaskRequest) (*router.Pin, string, error) {
	var pin *router.Pin
	if p := req.GetModelPin(); p != nil && (p.GetTier() != "" || p.GetModel() != "") {
		pin = &router.Pin{Tier: router.Tier(p.GetTier()), Model: p.GetModel()}
		if pin.Tier != "" && !router.ValidTier(pin.Tier) {
			return nil, "", herr.New(herr.BadInput, "unknown model_pin.tier %q (fast | balanced | frontier)", p.GetTier())
		}
	}
	mode := ""
	switch req.GetMemoryMode() {
	case harnessv1.MemoryMode_MEMORY_MODE_OFF:
		mode = loop.MemoryOff
	case harnessv1.MemoryMode_MEMORY_MODE_SHADOW:
		mode = loop.MemoryShadow
	}
	return pin, mode, nil
}
