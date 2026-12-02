/**
 * Webhook payload parsing (pure): Prometheus Alertmanager (webhook v4), Sentry (integration-platform `issue` /
 * `event_alert` / `error` / `metric_alert` resources and the legacy webhook plugin) and the generic JSON signal are
 * normalised into source-independent signals. Payload content is data, never instructions: strings are length-capped
 * and only used as labels / messages.
 */
import { PlatformError } from '../common/errors.js';
import { GenericSignalBatch, type GenericSignal, type NormalizedSignal, type Severity } from './types.js';

export interface IngestDefaults { project?: string | null; environment?: string | null; release?: string | null; now: string }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
};
/** RFC 3339 timestamp or null (Alertmanager uses 0001-01-01T00:00:00Z for "unset"). */
const ts = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString();
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1971 ? null : d.toISOString();
};
const stringLabels = (v: unknown, limit = 50): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!isObj(v)) return out;
  for (const [k, x] of Object.entries(v).slice(0, limit)) { const s = str(x); if (s !== null && /^[A-Za-z0-9_.:/-]{1,100}$/.test(k)) out[k] = s; }
  return out;
};
const firstOf = (labels: Record<string, string>, keys: string[]): string | null => { for (const k of keys) if (labels[k]) return labels[k]!; return null; };

/** Alertmanager / generic severity label → sev1–sev4 (null when unknown: the detection rules decide). */
export function mapSeverityLabel(v: string | null | undefined): Severity | null {
  const s = (v ?? '').toLowerCase().trim();
  if (/^sev[1-4]$/.test(s)) return s as Severity;
  if (['critical', 'page', 'p1', 'emergency', 'fatal'].includes(s)) return 'sev1';
  if (['high', 'error', 'major', 'p2'].includes(s)) return 'sev2';
  if (['warning', 'warn', 'minor', 'medium', 'p3'].includes(s)) return 'sev3';
  if (['info', 'low', 'none', 'p4', 'debug'].includes(s)) return 'sev4';
  return null;
}
/** Sentry level → severity: one error event is not an outage, so `error` is sev3 (bug filed on demand) and `fatal` sev2. */
export function mapSentryLevel(v: string | null | undefined): Severity {
  const s = (v ?? '').toLowerCase();
  return s === 'fatal' ? 'sev2' : s === 'error' ? 'sev3' : 'sev4';
}

// ------------------------------------------------------------------ Alertmanager
export function parseAlertmanager(body: unknown, d: IngestDefaults): NormalizedSignal[] {
  if (!isObj(body) || !Array.isArray(body.alerts)) throw new PlatformError('BAD_INPUT', 'not an Alertmanager webhook payload (expected {alerts: [...]})', 'INVALID_PAYLOAD');
  if (body.alerts.length > 500) throw new PlatformError('BAD_INPUT', 'too many alerts in one payload (max 500)', 'INVALID_PAYLOAD');
  const common = stringLabels(body.commonLabels);
  return body.alerts.filter(isObj).map((a): NormalizedSignal => {
    const labels = { ...common, ...stringLabels(a.labels) };
    const ann = stringLabels(a.annotations);
    const resolved = a.status === 'resolved';
    const name = labels.alertname ?? 'alertmanager.alert';
    const extra: Record<string, string> = {};
    const fp = str(a.fingerprint, 64); if (fp) extra.alertmanager_fingerprint = fp;
    const gen = str(a.generatorURL, 1000); if (gen) extra.generator_url = gen;
    return {
      source: 'alertmanager', kind: 'alert', name: name.slice(0, 200),
      value: num(ann.value ?? labels.value), threshold: num(ann.threshold ?? labels.threshold), comparison: labels.comparison === 'lt' ? 'lt' : 'gt',
      severity: mapSeverityLabel(labels.severity), classification: null,
      message: (ann.summary ?? ann.description ?? ann.message ?? name).slice(0, 4000),
      labels: { ...labels, ...extra },
      projectRef: firstOf(labels, ['msn_project', 'project']) ?? d.project ?? null,
      environmentRef: firstOf(labels, ['msn_environment', 'environment', 'env']) ?? d.environment ?? null,
      releaseRef: firstOf(labels, ['msn_release', 'release', 'version']) ?? d.release ?? null,
      resolved, observedAt: (resolved ? ts(a.endsAt) : ts(a.startsAt)) ?? d.now,
    };
  });
}

// ------------------------------------------------------------------ Sentry
const sentryTags = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (Array.isArray(v)) {
    for (const t of v.slice(0, 50)) {
      if (Array.isArray(t) && t.length === 2) { const k = str(t[0], 100); const x = str(t[1]); if (k && x) out[k] = x; }
      else if (isObj(t)) { const k = str(t.key, 100); const x = str(t.value); if (k && x) out[k] = x; }
    }
  } else Object.assign(out, stringLabels(v));
  return out;
};

export function parseSentry(body: unknown, d: IngestDefaults, resource?: string | null): NormalizedSignal[] {
  if (!isObj(body)) throw new PlatformError('BAD_INPUT', 'not a Sentry webhook payload', 'INVALID_PAYLOAD');
  const data = isObj(body.data) ? body.data : null;
  const action = str(body.action, 50)?.toLowerCase() ?? null;
  const base = (o: { name: string; message: string; severity: Severity; labels: Record<string, string>; env: string | null; release: string | null; project: string | null; at: string | null; resolved?: boolean; kind?: 'log' | 'alert' }): NormalizedSignal => ({
    source: 'sentry', kind: o.kind ?? 'log', name: o.name.slice(0, 200), value: null, threshold: null, comparison: 'gt', severity: o.severity,
    classification: o.kind === 'alert' ? null : 'error_rate', message: o.message.slice(0, 4000), labels: o.labels,
    projectRef: d.project ?? o.project, environmentRef: o.env ?? d.environment ?? null, releaseRef: o.release ?? d.release ?? null,
    resolved: o.resolved ?? false, observedAt: o.at ?? d.now,
  });

  // integration platform: issue resource
  if (data && isObj(data.issue)) {
    const i = data.issue;
    const id = str(i.id, 64); const title = str(i.title, 500) ?? 'Sentry issue';
    const project = isObj(i.project) ? str(i.project.slug, 128) : null;
    const labels: Record<string, string> = { sentry_resource: 'issue', ...(id ? { sentry_issue_id: id } : {}), ...(str(i.shortId) ? { sentry_short_id: str(i.shortId)! } : {}),
      ...(str(i.culprit) ? { culprit: str(i.culprit)! } : {}), ...(str(i.permalink, 1000) ? { url: str(i.permalink, 1000)! } : {}), ...(num(i.count) !== null ? { count: String(num(i.count)) } : {}) };
    return [base({ name: id ? `sentry.issue.${id}` : title, message: `${title}${labels.culprit ? ` (${labels.culprit})` : ''}`, severity: mapSentryLevel(str(i.level)), labels, env: null, release: null, project,
      at: ts(i.lastSeen) ?? ts(i.firstSeen), resolved: action === 'resolved' || action === 'ignored' || i.status === 'resolved' })];
  }
  // integration platform: event_alert / error resource
  if (data && isObj(data.event)) {
    const e = data.event;
    const tags = sentryTags(e.tags);
    const title = str(e.title, 500) ?? str(e.message, 500) ?? 'Sentry event';
    const issueId = str(e.issue_id, 64) ?? str(e.groupID, 64);
    const labels: Record<string, string> = { ...tags, sentry_resource: resource ?? 'event', ...(issueId ? { sentry_issue_id: issueId } : {}), ...(str(e.culprit) ? { culprit: str(e.culprit)! } : {}),
      ...(str(e.web_url, 1000) ? { url: str(e.web_url, 1000)! } : {}), ...(isObj(data.triggered_rule) || typeof data.triggered_rule === 'string' ? { rule: str(data.triggered_rule) ?? 'rule' } : {}) };
    return [base({ name: issueId ? `sentry.issue.${issueId}` : title, message: `${title}${labels.culprit ? ` (${labels.culprit})` : ''}`, severity: mapSentryLevel(str(e.level) ?? tags.level), labels,
      env: str(e.environment, 128) ?? tags.environment ?? null, release: str(e.release, 128) ?? tags.release ?? null, project: str(e.project, 128), at: ts(e.datetime) ?? ts(e.timestamp) })];
  }
  // integration platform: metric_alert resource
  if (data && isObj(data.metric_alert)) {
    const m = data.metric_alert;
    const rule = isObj(m.alert_rule) ? m.alert_rule : {};
    const name = str(rule.name, 200) ?? str(m.title, 200) ?? 'sentry.metric_alert';
    const sev: Severity = action === 'critical' ? 'sev2' : action === 'warning' ? 'sev3' : 'sev4';
    return [base({ name: `sentry.metric.${name}`, message: str(data.description_text, 4000) ?? str(data.description_title, 4000) ?? name, severity: sev, kind: 'alert',
      labels: { sentry_resource: 'metric_alert', ...(str(rule.aggregate) ? { aggregate: str(rule.aggregate)! } : {}) }, env: str(rule.environment, 128), release: null, project: null,
      at: ts(m.date_detected) ?? ts(m.date_started), resolved: action === 'resolved' })];
  }
  // legacy webhook plugin
  if (isObj(body.event) || str(body.message) || str(body.culprit)) {
    const e = isObj(body.event) ? body.event : {};
    const tags = sentryTags(e.tags);
    const title = str(e.title, 500) ?? str(body.message, 500) ?? 'Sentry event';
    const id = str(body.id, 64);
    const labels: Record<string, string> = { ...tags, sentry_resource: 'legacy', ...(id ? { sentry_issue_id: id } : {}), ...(str(body.culprit) ? { culprit: str(body.culprit)! } : {}), ...(str(body.url, 1000) ? { url: str(body.url, 1000)! } : {}) };
    return [base({ name: id ? `sentry.issue.${id}` : title, message: `${title}${labels.culprit ? ` (${labels.culprit})` : ''}`, severity: mapSentryLevel(str(body.level) ?? str(e.level)), labels,
      env: str(e.environment, 128) ?? tags.environment ?? null, release: str(e.release, 128) ?? tags.release ?? null, project: str(body.project_slug, 128) ?? str(body.project, 128), at: ts(e.datetime) ?? ts(e.timestamp) })];
  }
  throw new PlatformError('BAD_INPUT', 'unsupported Sentry webhook payload (expected an issue, event, metric_alert or legacy plugin payload)', 'INVALID_PAYLOAD');
}

// ------------------------------------------------------------------ generic
export function parseGeneric(body: unknown, d: IngestDefaults): NormalizedSignal[] {
  const r = GenericSignalBatch.safeParse(body);
  if (!r.success) throw new PlatformError('BAD_INPUT', `invalid signal: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`, 'INVALID_PAYLOAD');
  const list: GenericSignal[] = Array.isArray(r.data) ? r.data : 'signals' in r.data ? r.data.signals : [r.data];
  return list.map((s) => ({
    source: 'generic', kind: s.kind, name: s.name, value: s.value ?? null, threshold: s.threshold ?? null, comparison: s.comparison ?? 'gt',
    severity: s.severity ?? null, classification: s.classification ?? null, message: s.message || s.name, labels: s.labels,
    projectRef: s.project ?? d.project ?? null, environmentRef: s.environment, releaseRef: s.release ?? d.release ?? null, resolved: s.resolved, observedAt: s.observedAt ? new Date(s.observedAt).toISOString() : d.now,
  }));
}
