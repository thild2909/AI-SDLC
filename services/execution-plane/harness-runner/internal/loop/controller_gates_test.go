package loop

import (
	"reflect"
	"testing"
)

func TestApplicableGatesReadOnlyTask(t *testing.T) {
	all := []string{"G1", "G2", "G3"}
	if got := ApplicableGates(all, []string{"fs.read", "git.read"}); !reflect.DeepEqual(got, []string{"G1"}) {
		t.Fatalf("read-only task: %v", got)
	}
	if got := ApplicableGates(all, []string{"fs.read", "test.run"}); !reflect.DeepEqual(got, all) {
		t.Fatalf("check-capable task: %v", got)
	}
}
