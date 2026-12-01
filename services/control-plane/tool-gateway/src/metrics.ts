/** Minimal Prometheus text-format registry (counters, gauges, histograms) — no extra dependency. */
type Labels = Record<string, string>;
const key = (l: Labels) => Object.keys(l).sort().map((k) => `${k}="${String(l[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`).join(',');

class Counter {
  readonly values = new Map<string, number>();
  constructor(readonly name: string, readonly help: string) {}
  inc(l: Labels = {}, v = 1) { const k = key(l); this.values.set(k, (this.values.get(k) ?? 0) + v); }
  render(type = 'counter') {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${type}`];
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ''} ${v}`);
    return lines.join('\n');
  }
}
class Gauge extends Counter {
  set(l: Labels, v: number) { this.values.set(key(l), v); }
  override render() { return super.render('gauge'); }
}
class Histogram {
  private readonly data = new Map<string, { buckets: number[]; sum: number; count: number }>();
  constructor(readonly name: string, readonly help: string, readonly bounds: number[]) {}
  observe(l: Labels, v: number) {
    const k = key(l);
    let d = this.data.get(k);
    if (!d) { d = { buckets: this.bounds.map(() => 0), sum: 0, count: 0 }; this.data.set(k, d); }
    this.bounds.forEach((b, i) => { if (v <= b) d!.buckets[i]!++; });
    d.sum += v; d.count++;
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, d] of this.data) {
      const pre = k ? `${k},` : '';
      this.bounds.forEach((b, i) => lines.push(`${this.name}_bucket{${pre}le="${b}"} ${d.buckets[i]}`));
      lines.push(`${this.name}_bucket{${pre}le="+Inf"} ${d.count}`, `${this.name}_sum${k ? `{${k}}` : ''} ${d.sum}`, `${this.name}_count${k ? `{${k}}` : ''} ${d.count}`);
    }
    return lines.join('\n');
  }
}

export class Metrics {
  readonly invocations = new Counter('msn_tool_invocations_total', 'Tool invocations by capability, outcome and error code');
  readonly attempts = new Counter('msn_tool_backend_attempts_total', 'Backend attempts by backend and outcome (ok/code/skipped)');
  readonly duration = new Histogram('msn_tool_invocation_duration_ms', 'Invocation latency (ms)', [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]);
  readonly breakerOpen = new Gauge('msn_tool_breaker_open', 'Backends currently paused by the circuit breaker');
  readonly warnings = new Counter('msn_tool_warnings_total', 'Gateway warnings (audit/ownership/guard fallbacks)');
  readonly grpcRequests = new Counter('msn_tool_grpc_requests_total', 'gRPC requests by method and status');
  readonly resultsFlagged = new Counter('msn_tool_results_flagged_total', 'Tool results flagged by the prompt-injection screen (by capability, severity, policy verdict)');

  render(extra: { breaker?: { backendId: string; status: string }[] } = {}): string {
    if (extra.breaker) {
      this.breakerOpen.values.clear();
      for (const b of extra.breaker) this.breakerOpen.set({ backend: b.backendId, status: b.status }, 1);
    }
    return [this.invocations, this.attempts, this.duration, this.breakerOpen, this.warnings, this.grpcRequests, this.resultsFlagged].map((m) => m.render()).join('\n') + '\n';
  }
}
