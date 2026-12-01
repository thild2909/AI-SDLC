package domain

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestReleaseNeedsDeployment(t *testing.T) {
	require.False(t, ReleaseNeedsDeployment(T0))
	require.False(t, ReleaseNeedsDeployment(T1))
	require.True(t, ReleaseNeedsDeployment(T2), "G5 smoke comes from a deployment")
	require.True(t, ReleaseNeedsDeployment(T3))
	require.True(t, ReleaseNeedsDeployment(T4))
}
