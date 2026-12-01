"""verifier.default@1 (data/memory-profiles) — verifier tasks get memory instead of running without it."""
from __future__ import annotations

from memfx import Fx, retrieve_as, seed_approved


def test_verifier_retrieves_verification_memory(fx: Fx) -> None:
    known = seed_approved(fx, domain="verification", subject="check.e2e-login",
                          content="e2e login flow is flaky on cold cache; re-run once before judging", role="qa")
    r = retrieve_as(fx, "verifier", "verifier.default@1", query="e2e login flaky re-run verification",
                    token_budget=10_000)
    assert r.profile_id.startswith("verifier.default")
    assert known.memory_id in [i.memory_id for i in r.items]
