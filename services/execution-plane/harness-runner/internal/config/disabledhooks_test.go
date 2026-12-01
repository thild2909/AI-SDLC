package config

import (
	"reflect"
	"testing"
)

func TestDisabledHooksFromEnv(t *testing.T) {
	t.Setenv("MSN_HARNESS_DISABLED_HOOKS", " msn.lint-on-write, ,custom.hook ")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c.DisabledHooks, []string{"msn.lint-on-write", "custom.hook"}) {
		t.Fatalf("%q", c.DisabledHooks)
	}
	t.Setenv("MSN_HARNESS_DISABLED_HOOKS", "")
	if c, _ := Load(); c.DisabledHooks != nil {
		t.Fatalf("%q", c.DisabledHooks)
	}
}
