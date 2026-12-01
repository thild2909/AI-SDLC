/** Minimal Prometheus registry (text exposition 0.0.4): counters and histograms with labels. */
type Labels = Record<string, string>;
const key = (l: Labels) => Object.keys(l).sort().map((k) => `${k}="${String(l[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`).join(',');

class Counter {
  readonly values = new Map<string, number>();
  constructor(readonly name: string, readonly help: string) {}
  inc(labels: Labels = {}, by = 1) { const k = key(labels); this.values.set(k, (this.values.get(k) ?? 0) + by); }
  render() { return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`, ...[...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ''} ${v}`)].join('\n'); }
}
class Histogram {
  readonly series = new Map<string, { buckets: number[]; sum: number; count: number }>();
  constructor(readonly name: string, readonly help: string, readonly bounds: number[]) {}
  observe(labels: Labels, v: number) {
    const k = key(labels);
    const s = this.series.get(k) ?? { buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
    this.bounds.forEach((b, i) => { if (v <= b) s.buckets[i]!++; });
    s.sum += v; s.count++;
    this.series.set(k, s);
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, s] of this.series) {
      const pre = k ? `${k},` : '';
      this.bounds.forEach((b, i) => lines.push(`${this.name}_bucket{${pre}le="${b}"} ${s.buckets[i]}`));
      lines.push(`${this.name}_bucket{${pre}le="+Inf"} ${s.count}`, `${this.name}_sum${k ? `{${k}}` : ''} ${s.sum}`, `${this.name}_count${k ? `{${k}}` : ''} ${s.count}`);
    }
    return lines.join('\n');
  }
}

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export class Metrics {
  readonly httpDuration = new Histogram('http_server_request_duration_seconds', 'HTTP server request duration', SECONDS);
  readonly grpcDuration = new Histogram('rpc_server_duration_seconds', 'gRPC server call duration', SECONDS);
  readonly policyDecisions = new Counter('msn_policy_decisions_total', 'Policy decisions by phase and verdict');
  readonly outboxPublished = new Counter('msn_outbox_published_total', 'Outbox rows published to NATS');
  readonly outboxFailed = new Counter('msn_outbox_failed_total', 'Outbox publish failures');
  readonly outboxDeadLettered = new Counter('msn_outbox_dead_lettered_total', 'Outbox rows moved to the dead-letter queue after max attempts');
  readonly gateEvaluations = new Counter('msn_gate_evaluations_total', 'Gate evaluations by gate and status');
  private readonly started = Date.now();
  render(extra: Record<string, number> = {}): string {
    const gauges = Object.entries({ process_uptime_seconds: (Date.now() - this.started) / 1000, process_resident_memory_bytes: process.memoryUsage().rss, ...extra })
      .map(([n, v]) => `# TYPE ${n} gauge\n${n} ${v}`);
    return [this.httpDuration, this.grpcDuration, this.policyDecisions, this.outboxPublished, this.outboxFailed, this.outboxDeadLettered, this.gateEvaluations].map((m) => m.render()).concat(gauges).join('\n') + '\n';
  }
}
