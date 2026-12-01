"""Evaluation: benchmark runner (30 typed tasks), KPIs (pass@k / pass^k …), SE-Memory hooks, promotion gate, Loop C
(evaluation-gated self-improvement) and the DSPy optimisation hook gated by Loop C."""
from .catalog.configs import BASELINE, CONFIGS, FULL, HARNESS_ENHANCED, BenchConfig
from .catalog.se_memory import SCENARIOS
from .catalog.tasks import TASKS
from .gate import NIGHTLY_RULES, GateRule, GateVerdict, evaluate_gate
from .loop_c import CandidateChange, CandidateKind, CandidateState, LoopC, LoopCRefused
from .metrics import Kpis, TrialOutcome, compute_kpis, pass_at_k, pass_hat_k
from .models import BenchmarkTask, SeMemoryScenario, Threshold
from .report import BenchmarkReport, validate_report
from .runner import RunnerInfo, TaskRunner, TrialSpec, run_benchmark, select_tasks
from .se_memory import InMemoryMemoryProbe, MemoryProbe, SeMemoryScenarioRunner
from .simulated import SimulatedRunner

__all__ = [
    "BASELINE", "CONFIGS", "FULL", "HARNESS_ENHANCED", "NIGHTLY_RULES", "SCENARIOS", "TASKS", "BenchConfig",
    "BenchmarkReport", "BenchmarkTask", "CandidateChange", "CandidateKind", "CandidateState", "GateRule", "GateVerdict",
    "InMemoryMemoryProbe", "Kpis", "LoopC", "LoopCRefused", "MemoryProbe", "RunnerInfo", "SeMemoryScenario",
    "SeMemoryScenarioRunner", "SimulatedRunner", "TaskRunner", "Threshold", "TrialOutcome", "TrialSpec",
    "compute_kpis", "evaluate_gate", "pass_at_k", "pass_hat_k", "run_benchmark", "select_tasks", "validate_report",
]
