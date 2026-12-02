package workflows

import (
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/stretchr/testify/require"
)

// Design review covers the architect's contract, the designer's UI spec and the database role's data model; the data
// model's review package carries the migration-safety checklist.
func TestIsDesignTaskCoversDataModel(t *testing.T) {
	cases := []struct {
		pt   domain.PlannedTask
		want bool
		kind string
	}{
		{domain.PlannedTask{Role: "architect", OutputContract: "contract://wi/interface"}, true, "interface contract"},
		{domain.PlannedTask{Role: "architect"}, false, "interface contract"},
		{domain.PlannedTask{Role: "designer", OutputContract: "ui://wi/spec"}, true, "UI/UX design"},
		{domain.PlannedTask{Role: "database", OutputContract: "data://wi/model"}, true, "data model"},
		{domain.PlannedTask{Role: "backend", OwnershipPaths: []string{"src/**"}}, false, "interface contract"},
		{domain.PlannedTask{Role: "frontend", OwnershipPaths: []string{"web/**"}}, false, "interface contract"},
		{domain.PlannedTask{Role: "monitoring"}, false, "interface contract"},
	}
	for _, c := range cases {
		require.Equal(t, c.want, isDesignTask(c.pt), c.pt.Role)
		require.Equal(t, c.kind, designKind(c.pt), c.pt.Role)
	}
	cl := designChecklist(domain.PlannedTask{Role: "database"})
	require.NotEmpty(t, cl)
	require.Contains(t, cl[0], "backward_compatible")
	require.Nil(t, designChecklist(domain.PlannedTask{Role: "designer"}))
}
