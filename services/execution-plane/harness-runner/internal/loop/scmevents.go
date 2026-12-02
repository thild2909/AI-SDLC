package loop

// pullRequestCapabilities open a pull request through the Tool Gateway (SCM path); a successful call journals
// state.KPullRequestCreated (bench / audit: "open exactly one pull request").
var pullRequestCapabilities = map[string]bool{"scm.pr.create": true, "pr.create": true, "pr.publish_result": true}

func isPullRequestCreate(capability string) bool { return pullRequestCapabilities[capability] }

// pullRequestFacts of a successful PR-creating call: number / url / head / base from the first result item. nil when
// the item reports created=false (pr.publish_result found the PR already open: nothing was created).
func pullRequestFacts(callID, capability string, items []map[string]any) map[string]any {
	p := map[string]any{"call_id": callID, "capability": capability}
	if len(items) == 0 {
		return p
	}
	if created, ok := items[0]["created"].(bool); ok && !created {
		return nil
	}
	for _, k := range []string{"number", "url", "html_url", "head", "base", "state", "created"} {
		if v, ok := items[0][k]; ok && v != nil {
			p[k] = v
		}
	}
	return p
}
