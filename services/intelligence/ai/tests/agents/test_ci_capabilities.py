"""Tool Gateway CI tools map to vendor tools (role JSONs may grant `ci.gha_dispatch` / `ci.gha_run_status`)."""
from __future__ import annotations

from msn_ai.agents.capabilities import CAPABILITY_RE, expand, mapping_for, unmapped


def test_ci_tools_are_mapped_by_tool_id_and_gateway_capability() -> None:
    for cap in ("ci.gha_dispatch", "ci.gha_run_status", "ci.dispatch", "ci.run_status"):
        assert CAPABILITY_RE.match(cap) and mapping_for(cap) is not None
    d, s = mapping_for("ci.gha_dispatch"), mapping_for("ci.gha_run_status")
    assert d is not None and s is not None
    assert d.claude_code == ("Bash(gh workflow run:*)",) and d.network and not d.writes
    assert "Bash(gh run view:*)" in s.claude_code and s.network and not s.writes
    assert mapping_for("ci.dispatch") == d and mapping_for("ci.run_status") == s
    assert unmapped(["ci.gha_dispatch", "ci.gha_run_status"]) == []
    assert set(expand("ci.*")) == {"ci.dispatch", "ci.gha_dispatch", "ci.gha_run_status", "ci.run_status"}
