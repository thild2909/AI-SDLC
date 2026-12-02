package loop

import (
	"context"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// Memory modes (StartTaskRequest.memory_mode; memory ablation in benchmarks). "" / MemoryOn = normal.
const (
	MemoryOn     = "on"
	MemoryOff    = "off"
	MemoryShadow = "shadow"
)

// memorySlots are the Context Engine slots that carry recalled memories (incl. similar past failures).
var memorySlots = map[string]bool{"memory": true, "failures": true}

// ValidMemoryMode reports whether m is a known memory mode ("" = on).
func ValidMemoryMode(m string) bool {
	return m == "" || m == MemoryOn || m == MemoryOff || m == MemoryShadow
}

// assemble is the single Context Engine call of a session: it applies the session's memory mode to the package.
// off ⇒ the memory slots are dropped (the agent never sees recalled memories); shadow ⇒ the memories the engine
// retrieved are journaled (memory.retrieved mode=shadow) and then dropped, so a benchmark can measure what memory
// WOULD have contributed without it influencing the run.
func (c *Controller) assemble(ctx context.Context, s *Session, req *aiv1.AssembleRequest) (*aiv1.ContextPackage, error) {
	pkg, err := c.D.Svc.Context.Assemble(ctx, req)
	if err != nil || pkg == nil || s == nil || s.St == nil {
		return pkg, err
	}
	switch s.St.MemoryMode {
	case MemoryOff, MemoryShadow:
		if s.St.MemoryMode == MemoryShadow && s.J != nil {
			if _, jerr := s.J.Append(ctx, state.KMemoryRetrieved, map[string]any{"at": "shadow", "via": "context_engine", "mode": MemoryShadow,
				"memory_ids": memoryRefs(pkg), "context_package": pkg.GetPackageId(), "delivered": false}); jerr != nil {
				return nil, jerr
			}
		}
		return withoutMemory(pkg), nil
	}
	return pkg, nil
}

// withoutMemory returns a copy of pkg without its memory slots (the token count is reduced accordingly).
func withoutMemory(pkg *aiv1.ContextPackage) *aiv1.ContextPackage {
	out := &aiv1.ContextPackage{PackageId: pkg.GetPackageId(), Digest: pkg.GetDigest(), FidelityLedger: pkg.GetFidelityLedger(), Tokens: pkg.GetTokens(),
		System: pkg.GetSystem(), Prefix: pkg.GetPrefix()}
	for _, sl := range pkg.GetSlots() {
		if memorySlots[sl.GetName()] {
			out.Tokens -= sl.GetTokens()
			continue
		}
		out.Slots = append(out.Slots, sl)
	}
	return out
}
