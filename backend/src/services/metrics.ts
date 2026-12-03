/**
 * Dependency-free metrics registry.
 *
 * Exposes Prometheus text and a JSON snapshot. Label cardinality is bounded:
 * names are validated, label values are truncated, and at most 500 series are
 * kept per metric. This is deliberately small; an external collector can scrape
 * /api/metrics, and traces can be exported via OTLP (see observability.ts).
 */
export type Labels = Record<string, string | number | boolean | null | undefined>;

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const MAX_SERIES = 500;
const MAX_LABEL_VALUE = 100;

interface Series {
  labels: Record<string, string>;
  value: number;
  count?: number;
  sum?: number;
  buckets?: Record<string, number>;
}

interface Metric {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
  series: Map<string, Series>;
}

const metrics = new Map<string, Metric>();
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function cleanName(name: any) {
  const text = String(name || '').trim();
  if (!NAME_RE.test(text)) throw new Error(`Invalid metric name: ${text.slice(0, 80)}`);
  return text;
}

function cleanLabels(labels: Labels = {}) {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    if (value === undefined || value === null) continue;
    if (!NAME_RE.test(key)) continue;
    out[key] = String(value).slice(0, MAX_LABEL_VALUE).replace(/[\n\r]/g, ' ');
  }
  return out;
}

function labelKey(labels: Record<string, string>) {
  return Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',');
}

function getMetric(name: string, type: Metric['type'], help = '') {
  const key = cleanName(name);
  let metric = metrics.get(key);
  if (!metric) {
    metric = { name: key, help, type, series: new Map() };
    metrics.set(key, metric);
  }
  if (metric.type !== type) throw new Error(`Metric ${key} is already a ${metric.type}`);
  return metric;
}

function seriesFor(metric: Metric, labels: Labels) {
  const clean = cleanLabels(labels);
  const key = labelKey(clean);
  let series = metric.series.get(key);
  if (!series) {
    if (metric.series.size >= MAX_SERIES) {
      // Fold overflow into one bounded bucket rather than growing without limit.
      const overflowKey = '__overflow__=true';
      series = metric.series.get(overflowKey);
      if (!series) {
        series = { labels: { __overflow__: 'true' }, value: 0, count: 0, sum: 0, buckets: {} };
        metric.series.set(overflowKey, series);
      }
      return series;
    }
    series = { labels: clean, value: 0, count: 0, sum: 0, buckets: {} };
    metric.series.set(key, series);
  }
  return series;
}

export function increment(name: string, labels: Labels = {}, value = 1) {
  const metric = getMetric(name, 'counter');
  seriesFor(metric, labels).value += Number(value) || 0;
}

export function gauge(name: string, value: number, labels: Labels = {}) {
  const metric = getMetric(name, 'gauge');
  seriesFor(metric, labels).value = Number(value) || 0;
}

export function observe(name: string, value: number, labels: Labels = {}, buckets = DEFAULT_BUCKETS) {
  const metric = getMetric(name, 'histogram');
  const series = seriesFor(metric, labels);
  const amount = Number(value);
  if (!Number.isFinite(amount)) return;
  series.value += amount;
  series.count = (series.count || 0) + 1;
  series.sum = (series.sum || 0) + amount;
  const list = series.buckets || (series.buckets = {});
  for (const bound of buckets) {
    if (amount <= bound) list[String(bound)] = (list[String(bound)] || 0) + 1;
  }
}

function escape(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function labelText(labels: Record<string, string>) {
  const entries = Object.entries(labels).filter(([key]) => key !== '__overflow__');
  if (!entries.length) return '';
  return `{${entries.map(([k, v]) => `${k}="${escape(v)}"`).join(',')}}`;
}

export function snapshot() {
  const mem = process.memoryUsage();
  gauge('process_uptime_seconds', Math.round(process.uptime() * 1000) / 1000);
  gauge('process_resident_memory_bytes', mem.rss);
  gauge('nodejs_heap_used_bytes', mem.heapUsed);
  const out: any = {};
  for (const metric of metrics.values()) {
    out[metric.name] = {
      type: metric.type,
      help: metric.help,
      series: [...metric.series.values()].map((s) => ({ ...s, labels: { ...s.labels } })),
    };
  }
  return out;
}

export function renderPrometheus() {
  snapshot();
  const lines: string[] = [];
  for (const metric of metrics.values()) {
    if (metric.help) lines.push(`# HELP ${metric.name} ${metric.help}`);
    lines.push(`# TYPE ${metric.name} ${metric.type}`);
    for (const series of metric.series.values()) {
      const labels = labelText(series.labels);
      if (metric.type === 'histogram') {
        // Bucket counts are already cumulative: each observation increments every
        // bound it is less than or equal to.
        for (const [bound, count] of Object.entries(series.buckets || {}).sort(([a], [b]) => Number(a) - Number(b))) {
          lines.push(`${metric.name}_bucket${labelText({ ...series.labels, le: bound })} ${count}`);
        }
        lines.push(`${metric.name}_bucket${labelText({ ...series.labels, le: '+Inf' })} ${series.count || 0}`);
        lines.push(`${metric.name}_sum${labels} ${series.sum || 0}`);
        lines.push(`${metric.name}_count${labels} ${series.count || 0}`);
      } else {
        lines.push(`${metric.name}${labels} ${series.value}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function resetMetrics() {
  metrics.clear();
}

export default { increment, gauge, observe, snapshot, renderPrometheus, resetMetrics };
