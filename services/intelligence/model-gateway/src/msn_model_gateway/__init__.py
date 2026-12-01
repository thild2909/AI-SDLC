"""MSN Model Gateway: LiteLLM Router + MSN plugins (tenant policy, redaction, budgets, posture-preserving failover)."""
import os

# Use the bundled model cost map (no network fetch at import; air-gapped friendly). Must precede `import litellm`.
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

__version__ = "0.1.0"
