package clients

import (
	"encoding/json"
	"testing"
)

func TestMergeDeploymentsKeepsTheWeakestPosture(t *testing.T) {
	var ds []gwDeployment
	if err := json.Unmarshal([]byte(`[{"model":"m","provider_kind":"anthropic","posture":70},{"model":"m","provider_kind":"bedrock","posture":50},{"model":"n"}]`), &ds); err != nil {
		t.Fatal(err)
	}
	ms := MergeDeployments(ds, nil)
	if len(ms) != 2 || ms[0].Posture == nil || *ms[0].Posture != 50 || ms[1].Posture != nil {
		t.Fatalf("%+v", ms)
	}
}
