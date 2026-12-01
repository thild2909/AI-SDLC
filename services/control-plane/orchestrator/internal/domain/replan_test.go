package domain

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestIsSpecAttribution(t *testing.T) {
	for _, s := range []string{
		"SPEC failure: AC-02 contradicts AC-01 — return to Product Intelligence; no code changes",
		"judge: ac_contradictory=yes",
		"T-1: failed (failure_class=SPEC)",
		"spec defect: acceptance criterion untestable",
		"plan_defect: task T-2 owns no path for AC-03",
	} {
		require.True(t, IsSpecAttribution(s), s)
	}
	for _, s := range []string{
		"", "node crashed", "Use SES or SMTP?", "CODE_LOGIC: test failed", "specification looks fine", "T-1: failed (OUTCOME_FAILED)",
	} {
		require.False(t, IsSpecAttribution(s), s)
	}
}
