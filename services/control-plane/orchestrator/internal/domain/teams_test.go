package domain

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// The Go role → team map mirrors msn_ai/core/teams.py (the single source).
func TestRoleTeamMirrorsPythonRegistry(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "intelligence", "ai", "src", "msn_ai", "core", "teams.py"))
	require.NoError(t, err)
	re := regexp.MustCompile(`AgentRole\.([A-Z_]+): Team\.([A-Z]+)`)
	py := map[string]string{}
	for _, m := range re.FindAllStringSubmatch(string(b), -1) {
		py[m[1]] = m[2]
	}
	require.Len(t, py, len(RoleTeam))
	for role, team := range RoleTeam {
		require.Equal(t, team, strings.ToLower(py[strings.ToUpper(role)]), role)
	}
	require.Equal(t, "development", SupervisedTeam("T-sup-development"))
	require.Equal(t, "", SupervisedTeam("T-sup-nope"))
	require.Equal(t, "", SupervisedTeam("T-01-be"))
}

func TestParseTeamReviewKeepsOnlyMembers(t *testing.T) {
	tr, ok := ParseTeamReview(`team-review@1 {"team":"development","needs_fix":{"T-1":"fix","T-9":"x","T-2":""}}`, []string{"T-1", "T-2"})
	require.True(t, ok)
	require.Equal(t, map[string]string{"T-1": "fix", "T-2": "supervisor requested changes"}, tr.NeedsFix)
	require.Equal(t, []string{"T-1", "T-2"}, tr.SortedMembers())
	_, ok = ParseTeamReview(`team-review@1 {"needs_fix":{"T-9":"x"}}`, []string{"T-1"})
	require.False(t, ok)
	_, ok = ParseTeamReview("OUTCOME_READY_FOR_VERIFICATION", []string{"T-1"})
	require.False(t, ok)
	_, ok = ParseTeamReview("team-review@1 {broken", []string{"T-1"})
	require.False(t, ok)
}
