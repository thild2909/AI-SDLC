package fakes

import (
	"context"
	"fmt"
	"sync"

	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"google.golang.org/protobuf/types/known/structpb"
)

// StoryFrame is the status a fake story reports on one `stories` poll.
type StoryFrame struct{ Status, WorkflowStatus string }

type fakeStory struct {
	id, title, priority, parent string
	deps                        []string
	status, workflowStatus      string
	orchestration               string
	frames                      []StoryFrame
	reworks                     int
}

// ProjectWorld is the fake platform ProjectRunService (ProjectLifecycle steps).
type ProjectWorld struct {
	mu sync.Mutex
	// --- script
	Mode              string            // supervised | requester (decides `classify` of project.backlog_accept)
	Features          int               // features proposed for the epic (default 2)
	StoriesPerFeature int               // stories proposed per feature (default 2)
	Priority          map[string]string // story id → priority (default must)
	DependsOn         map[string][]string
	Frames            map[string][]StoryFrame // story id → frames after its submission (default: in_progress, done)
	ReworkFrames      map[string][]StoryFrame // story id → frames after a rework (default: in_progress, done)
	UsageTokens       int64
	UsageUSD          float64
	UsagePerPoll      float64 // USD added on every `stories` poll
	ReleaseStatuses   []string
	ReleaseSkipped    bool
	// --- recordings
	Steps      []string
	Inputs     map[string][]map[string]any
	Submitted  []string
	Reworked   []string
	Decisions  []map[string]any
	Classified []string
	Finished   map[string]any
	Phases     []string
	PRD        bool

	stories   map[string]*fakeStory
	order     []string
	proposals map[string][]string // proposal id → refs
}

// NewProjectWorld returns a happy-path project script.
func NewProjectWorld(mode string) *ProjectWorld {
	return &ProjectWorld{Mode: mode, Features: 2, StoriesPerFeature: 2, Priority: map[string]string{}, DependsOn: map[string][]string{}, Frames: map[string][]StoryFrame{},
		ReworkFrames: map[string][]StoryFrame{}, Inputs: map[string][]map[string]any{}, stories: map[string]*fakeStory{}, proposals: map[string][]string{}}
}

// Count returns how many times a step ran.
func (w *ProjectWorld) Count(step string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := 0
	for _, s := range w.Steps {
		if s == step {
			n++
		}
	}
	return n
}

// Snapshot returns story id → status.
func (w *ProjectWorld) Snapshot() map[string]string {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := map[string]string{}
	for id, s := range w.stories {
		out[id] = s.status
	}
	return out
}

// Projects serves ProjectRunService.Step on the fake world.
type Projects struct {
	platformv1.UnimplementedProjectRunServiceServer
	P *ProjectWorld
}

func (s Projects) Step(_ context.Context, r *platformv1.ProjectStepRequest) (*platformv1.ProjectStepResponse, error) {
	w := s.P
	w.mu.Lock()
	defer w.mu.Unlock()
	in := r.GetInput().AsMap()
	w.Steps = append(w.Steps, r.GetStep())
	w.Inputs[r.GetStep()] = append(w.Inputs[r.GetStep()], in)
	out, err := w.step(r.GetStep(), in)
	if err != nil {
		return nil, err
	}
	st, err := structpb.NewStruct(out)
	if err != nil {
		return nil, err
	}
	return &platformv1.ProjectStepResponse{Output: st}, nil
}

func (w *ProjectWorld) step(step string, in map[string]any) (map[string]any, error) {
	str := func(k string) string { v, _ := in[k].(string); return v }
	switch step {
	case "phase":
		w.Phases = append(w.Phases, str("phase"))
		return map[string]any{}, nil
	case "classify":
		action := str("action")
		w.Classified = append(w.Classified, action)
		human := action == "project.prd" || action == "project.budget" || (action == "project.backlog_accept" && w.Mode != "requester")
		cls := "reversible_technical"
		if action == "project.prd" || action == "project.budget" {
			cls = "business_critical"
		}
		return map[string]any{"decisionClass": cls, "rule": "fake", "reversible": !human, "needsHuman": human}, nil
	case "decision":
		w.Decisions = append(w.Decisions, in)
		return map[string]any{}, nil
	case "record_prd", "estimate", "deliver":
		return map[string]any{}, nil
	case "confirm_prd":
		w.PRD = true
		return map[string]any{}, nil
	case "decompose":
		parent, level := str("workItemId"), str("childLevel")
		n := w.Features
		if level == "story" {
			n = w.StoriesPerFeature
		}
		pid := fmt.Sprintf("prop-%s-%s", parent, level)
		items := []any{}
		refs := []string{}
		for i := 1; i <= n; i++ {
			ref := fmt.Sprintf("R%d", i)
			refs = append(refs, ref)
			items = append(items, map[string]any{"ref": ref, "title": fmt.Sprintf("%s %s %d", parent, level, i), "priority": "must"})
		}
		w.proposals[pid] = refs
		return map[string]any{"proposalId": pid, "items": items}, nil
	case "accept":
		parent, pid := str("workItemId"), str("proposalId")
		created := []any{}
		for i := range w.proposals[pid] {
			var id string
			if parent == "EPIC-1" {
				id = fmt.Sprintf("F-%d", i+1)
			} else {
				id = fmt.Sprintf("S-%s-%d", parent, i+1)
				p := w.Priority[id]
				if p == "" {
					p = "must"
				}
				w.stories[id] = &fakeStory{id: id, title: "story " + id, priority: p, parent: parent, deps: w.DependsOn[id], status: "intake"}
				w.order = append(w.order, id)
			}
			created = append(created, map[string]any{"ref": w.proposals[pid][i], "workItemId": id})
		}
		return map[string]any{"created": created}, nil
	case "stories":
		list := []any{}
		for _, id := range w.order {
			s := w.stories[id]
			if s.orchestration == "submitted" && len(s.frames) > 0 {
				s.status, s.workflowStatus = s.frames[0].Status, s.frames[0].WorkflowStatus
				s.frames = s.frames[1:]
			}
			deps := []any{}
			for _, d := range s.deps {
				deps = append(deps, d)
			}
			list = append(list, map[string]any{"workItemId": id, "title": s.title, "level": "story", "priority": s.priority, "status": s.status, "dependsOn": deps,
				"orchestration": s.orchestration, "reworkRound": float64(s.reworks), "workflowStatus": s.workflowStatus})
		}
		w.UsageUSD += w.UsagePerPoll
		return map[string]any{"stories": list, "usage": map[string]any{"tokens": float64(w.UsageTokens), "usd": w.UsageUSD}}, nil
	case "submit":
		id := str("workItemId")
		s := w.stories[id]
		if s == nil {
			return map[string]any{"orchestration": "refused", "error": "unknown"}, nil
		}
		w.Submitted = append(w.Submitted, id)
		s.orchestration = "submitted"
		if f, ok := w.Frames[id]; ok {
			s.frames = append([]StoryFrame{}, f...)
		} else {
			s.frames = []StoryFrame{{Status: "in_progress"}, {Status: "done"}}
		}
		return map[string]any{"orchestration": "submitted"}, nil
	case "rework":
		id := str("workItemId")
		s := w.stories[id]
		w.Reworked = append(w.Reworked, id)
		s.reworks++
		s.workflowStatus = ""
		if f, ok := w.ReworkFrames[id]; ok {
			s.frames = append([]StoryFrame{}, f...)
		} else {
			s.frames = []StoryFrame{{Status: "in_progress"}, {Status: "done"}}
		}
		return map[string]any{"orchestration": "submitted", "round": float64(s.reworks)}, nil
	case "acceptance":
		must, done := 0, 0
		for _, s := range w.stories {
			if s.priority == "must" {
				must++
				if s.status == "done" || s.status == "releasing" {
					done++
				}
			}
		}
		return map[string]any{"passed": must == done && must > 0, "mustTotal": float64(must), "mustDone": float64(done), "uncovered": []any{}, "notes": []any{}}, nil
	case "release":
		if w.ReleaseSkipped {
			return map[string]any{"status": "skipped", "reason": "no environment"}, nil
		}
		return map[string]any{"status": "submitted", "releaseId": "rel-1", "environment": "prod", "environmentKind": "production"}, nil
	case "release_status":
		st := "released"
		if len(w.ReleaseStatuses) > 0 {
			st = w.ReleaseStatuses[0]
			if len(w.ReleaseStatuses) > 1 {
				w.ReleaseStatuses = w.ReleaseStatuses[1:]
			}
		}
		if st == "released" {
			for _, s := range w.stories {
				if s.status == "releasing" {
					s.status = "done"
				}
			}
		}
		return map[string]any{"status": st}, nil
	case "finish":
		w.Finished = in
		return map[string]any{}, nil
	}
	return nil, fmt.Errorf("unknown step %s", step)
}
