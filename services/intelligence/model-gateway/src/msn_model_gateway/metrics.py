"""Minimal Prometheus text-format registry (counters, gauges with collectors, histograms). No extra dependency."""
from __future__ import annotations

import math
import threading
from collections.abc import Callable, Iterable

Labels = dict[str, str]
_DEFAULT_BUCKETS = (0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300)


def _esc(v: str) -> str:
    return v.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _fmt_labels(labels: Labels, extra: tuple[tuple[str, str], ...] = ()) -> str:
    items = sorted(labels.items()) + list(extra)
    return "{" + ",".join(f'{k}="{_esc(str(v))}"' for k, v in items) + "}" if items else ""


def _num(v: float) -> str:
    if v == math.inf:
        return "+Inf"
    return repr(int(v)) if float(v).is_integer() else repr(round(v, 10))


class _Metric:
    kind = "untyped"

    def __init__(self, name: str, help_: str) -> None:
        self.name, self.help = name, help_
        self._lock = threading.Lock()

    def header(self) -> list[str]:
        return [f"# HELP {self.name} {self.help}", f"# TYPE {self.name} {self.kind}"]


class Counter(_Metric):
    kind = "counter"

    def __init__(self, name: str, help_: str) -> None:
        super().__init__(name, help_)
        self._v: dict[tuple[tuple[str, str], ...], float] = {}

    def inc(self, labels: Labels, value: float = 1.0) -> None:
        if value < 0:
            raise ValueError("counter cannot decrease")
        key = tuple(sorted(labels.items()))
        with self._lock:
            self._v[key] = self._v.get(key, 0.0) + value

    def value(self, labels: Labels) -> float:
        return self._v.get(tuple(sorted(labels.items())), 0.0)

    def render(self) -> list[str]:
        return [f"{self.name}{_fmt_labels(dict(k))} {_num(v)}" for k, v in sorted(self._v.items())]


class Gauge(_Metric):
    kind = "gauge"

    def __init__(self, name: str, help_: str, collect: Callable[[], Iterable[tuple[Labels, float]]]) -> None:
        super().__init__(name, help_)
        self._collect = collect

    def render(self) -> list[str]:
        return [f"{self.name}{_fmt_labels(lbl)} {_num(v)}" for lbl, v in self._collect()]


class Histogram(_Metric):
    kind = "histogram"

    def __init__(self, name: str, help_: str, buckets: tuple[float, ...] = _DEFAULT_BUCKETS) -> None:
        super().__init__(name, help_)
        self.buckets = tuple(sorted(buckets)) + (math.inf,)
        self._v: dict[tuple[tuple[str, str], ...], list[float]] = {}

    def observe(self, value: float, labels: Labels) -> None:
        key = tuple(sorted(labels.items()))
        with self._lock:
            s = self._v.setdefault(key, [0.0] * (len(self.buckets) + 2))
            for i, b in enumerate(self.buckets):
                if value <= b:
                    s[i] += 1
            s[-2] += value
            s[-1] += 1

    def render(self) -> list[str]:
        out: list[str] = []
        for key, s in sorted(self._v.items()):
            lbl = dict(key)
            for i, b in enumerate(self.buckets):
                out.append(f"{self.name}_bucket{_fmt_labels(lbl, (('le', _num(b)),))} {_num(s[i])}")
            out.append(f"{self.name}_sum{_fmt_labels(lbl)} {_num(s[-2])}")
            out.append(f"{self.name}_count{_fmt_labels(lbl)} {_num(s[-1])}")
        return out


class Registry:
    def __init__(self) -> None:
        self._metrics: list[_Metric] = []

    def counter(self, name: str, help_: str) -> Counter:
        m = Counter(name, help_)
        self._metrics.append(m)
        return m

    def gauge(self, name: str, help_: str, collect: Callable[[], Iterable[tuple[Labels, float]]]) -> Gauge:
        m = Gauge(name, help_, collect)
        self._metrics.append(m)
        return m

    def histogram(self, name: str, help_: str, buckets: tuple[float, ...] = _DEFAULT_BUCKETS) -> Histogram:
        m = Histogram(name, help_, buckets)
        self._metrics.append(m)
        return m

    def render(self) -> str:
        lines: list[str] = []
        for m in self._metrics:
            lines += m.header() + m.render()  # type: ignore[attr-defined]
        return "\n".join(lines) + "\n"


class GatewayMetrics:
    def __init__(self, registry: Registry | None = None) -> None:
        r = self.registry = registry or Registry()
        self.requests = r.counter("msn_mgw_requests_total", "Inference requests by endpoint, tenant, provider, model and outcome")
        self.tokens = r.counter("msn_llm_tokens_total", "LLM tokens by tenant, provider, model and type (input, cache_read, cache_write, output)")
        self.cost = r.counter("msn_llm_cost_usd_total", "LLM cost in USD by tenant, provider and model")
        self.latency = r.histogram("msn_llm_request_duration_seconds", "End-to-end LLM call latency by tenant, provider and model")
        self.ttft = r.histogram("msn_llm_time_to_first_chunk_seconds", "Streaming time to first chunk by provider and model")
        self.errors = r.counter("msn_llm_errors_total", "Upstream errors by tenant, provider, model and kind (deterministic, transient, client_error)")
        self.failovers = r.counter("msn_mgw_failovers_total", "Requests served by a non-primary deployment")
        self.redactions = r.counter("msn_mgw_redactions_total", "Redactions by tenant, phase and kind")
        self.denials = r.counter("msn_mgw_policy_denials_total", "Requests denied by tenant policy / budget / auth")
        self.guard_errors = r.counter("msn_mgw_guard_errors_total", "Rust guard ScanSecrets failures (local scanner used)")
