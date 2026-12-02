"""An empty model answer (offline mock: {"note": …}) falls back to the rule twin instead of an empty draft."""
from msn_ai.architecture.drafting import GENERATOR_RULES, draft_from_spec
from msn_ai.core.llm import LLMResponse


class _EmptyLLM:
    def complete(self, req):  # noqa: ANN001, ANN201
        return LLMResponse(text='{"note": "offline mock deployment (devstack)"}', model="mock-chat", tokens_in=1, tokens_out=1)


def test_empty_model_answer_uses_rule_twin() -> None:
    d = draft_from_spec(_EmptyLLM(), tenant_id="t", title="Customer sort",  # type: ignore[arg-type]
                        spec_text="As a sales user I want to sort customers. The web UI calls the Customer API.")
    assert d.generator == GENERATOR_RULES
    assert any(w.startswith("llm_output_empty") for w in d.warnings)
    assert [x.kind for x in d.diagrams][:1] == ["c4_context"]
