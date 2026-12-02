package domain

import (
	"encoding/json"
	"sort"
	"strings"
)

// Agent organisation (docs/modules/agent-organization.md): 8 teams, one supervisor role parameterised by team.
// Mirror of services/intelligence/ai msn_ai/core/teams.py (the single source); teams_test.go pins the table.

// RoleTeam maps an agent role to its team (orchestrator and supervisor belong to none).
var RoleTeam = map[string]string{
	"product": "product", "ba": "product", "planner": "product", "estimator": "product",
	"architect": "architecture", "database": "architecture",
	"designer":  "design",
	"developer": "development", "frontend": "development", "backend": "development", "ai_engineer": "development", "integration": "development",
	"qa": "qa", "test_planner": "qa", "reviewer": "qa", "verifier": "qa",
	"security": "security", "compliance": "security",
	"devops": "devops", "release": "devops", "monitoring": "devops",
	"docs": "knowledge",
}

// SupervisorPrefix: a team supervisor's plan task id is SupervisorPrefix + team (T-sup-development).
const SupervisorPrefix = "T-sup-"

// TeamReviewOutcome prefixes the graph node outcome of a supervisor awaiting verification whose team-review@1 marks
// member tasks needs_fix (msn_ai.agents.graph.TEAM_REVIEW_OUTCOME): "team-review@1 {json}".
const TeamReviewOutcome = "team-review@1 "

// TeamReview is the part of a supervisor's team-review@1 the orchestrator acts on.
type TeamReview struct {
	Team     string            `json:"team"`
	NeedsFix map[string]string `json:"needs_fix"` // member plan task id → guidance
	Findings []string          `json:"findings,omitempty"`
}

// SupervisedTeam returns the team of a supervisor task id ("" for any other id).
func SupervisedTeam(taskID string) string {
	if !strings.HasPrefix(taskID, SupervisorPrefix) {
		return ""
	}
	team := strings.TrimPrefix(taskID, SupervisorPrefix)
	for _, t := range RoleTeam {
		if t == team {
			return team
		}
	}
	return ""
}

// ParseTeamReview decodes a supervisor node outcome. Only the supervisor's own members (its plan dependencies) can be
// sent back; anything else (or an outcome without the prefix / unparsable) yields ok=false.
func ParseTeamReview(outcome string, members []string) (TeamReview, bool) {
	if !strings.HasPrefix(outcome, TeamReviewOutcome) {
		return TeamReview{}, false
	}
	var tr TeamReview
	if err := json.Unmarshal([]byte(strings.TrimPrefix(outcome, TeamReviewOutcome)), &tr); err != nil {
		return TeamReview{}, false
	}
	allowed := map[string]bool{}
	for _, m := range members {
		allowed[m] = true
	}
	fixes := map[string]string{}
	for id, g := range tr.NeedsFix {
		if allowed[id] {
			if strings.TrimSpace(g) == "" {
				g = "supervisor requested changes"
			}
			fixes[id] = g
		}
	}
	tr.NeedsFix = fixes
	return tr, len(fixes) > 0
}

// SortedMembers returns the member ids of a team review in a deterministic order (workflow code).
func (tr TeamReview) SortedMembers() []string {
	out := make([]string, 0, len(tr.NeedsFix))
	for id := range tr.NeedsFix {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}
