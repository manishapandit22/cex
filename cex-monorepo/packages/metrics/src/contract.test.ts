import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import yaml from 'yaml';

/**
 * An alert that names a metric nobody emits never fires, and a dashboard panel for one stays empty; both look fine
 * until the day they are needed. This reads the alert rules and the Grafana dashboard, pulls out every metric name,
 * and checks that the code (or a script, or a standard exporter) really produces it.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function* files(dir: string, accept: (name: string) => boolean): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.next', 'coverage'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full, accept);
    else if (accept(entry.name)) yield full;
  }
}

/** Every metric name the repository emits, with histogram suffixes expanded. */
function emittedMetrics(): Set<string> {
  const names = new Set<string>();
  const add = (name: string, histogram = false): void => {
    names.add(name);
    if (histogram) for (const suffix of ['_bucket', '_sum', '_count']) names.add(`${name}${suffix}`);
  };
  const sources = [...files(path.join(root, 'apps'), (n) => n.endsWith('.ts') && !n.endsWith('.test.ts')), ...files(path.join(root, 'packages'), (n) => n.endsWith('.ts') && !n.endsWith('.test.ts') && !n.endsWith('.d.ts')), ...files(path.join(root, 'deploy'), (n) => n.endsWith('.sh'))];
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\.(counter|gauge|histogram)\(\s*'([a-zA-Z_:][a-zA-Z0-9_:]*)'/g)) add(match[2]!, match[1] === 'histogram');
    for (const match of text.matchAll(/# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram)/g)) add(match[1]!, match[2] === 'histogram');
  }
  // From the standard exporters and Prometheus itself, not from this code.
  for (const name of ['up', 'node_filesystem_avail_bytes', 'node_filesystem_size_bytes']) add(name);
  return names;
}

const PROMQL_WORDS = new Set([
  'rate', 'increase', 'sum', 'avg', 'max', 'min', 'count', 'histogram_quantile', 'time', 'humanize', 'humanizePercentage',
  'or', 'and', 'unless', 'on', 'ignoring', 'by', 'without', 'group_left', 'group_right', 'bool', 'le', 'value',
]);

/** Metric names used in a PromQL expression: identifiers left after dropping label selectors, ranges and clauses. */
function metricsIn(expr: string): string[] {
  const stripped = expr
    .replace(/\{[^}]*\}/g, '')            // label selectors: {job="engine", status=~"5.."}
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')           // ranges: [5m]
    .replace(/\b(by|on|ignoring|without)\s*\([^)]*\)/g, ''); // clauses that list label names
  return [...stripped.matchAll(/[a-zA-Z_:][a-zA-Z0-9_:]*/g)].map((m) => m[0]).filter((word) => !PROMQL_WORDS.has(word) && !/^\d/.test(word));
}

describe('alerts and dashboards refer to metrics that exist', () => {
  const emitted = emittedMetrics();

  it('finds the metrics the services really emit (so an empty set cannot make this pass)', () => {
    for (const name of ['engine_seq', 'engine_command_latency_seconds_bucket', 'http_requests_total', 'dbw_lag_seconds', 'dbw_last_engine_seq', 'md_last_engine_seq', 'ws_connections', 'reconcile_ok', 'backup_last_success_timestamp_seconds', 'process_resident_memory_bytes', 'engine_invariant_failures_total']) {
      expect(emitted.has(name), name).toBe(true);
    }
    expect(emitted.size).toBeGreaterThan(40);
  });

  it('every metric in every alert rule is emitted', () => {
    const doc = yaml.parse(fs.readFileSync(path.join(root, 'deploy/prometheus/alerts.yml'), 'utf8')) as { groups: Array<{ rules: Array<{ alert: string; expr: string }> }> };
    const rules = doc.groups.flatMap((group) => group.rules);
    expect(rules.length).toBeGreaterThanOrEqual(10);
    for (const rule of rules) {
      const used = metricsIn(rule.expr);
      expect(used.length, `${rule.alert} uses no metric`).toBeGreaterThan(0);
      for (const name of used) expect(emitted.has(name), `${rule.alert} uses ${name}, which nothing emits`).toBe(true);
    }
  });

  it('every metric in every dashboard panel is emitted', () => {
    const dashboard = JSON.parse(fs.readFileSync(path.join(root, 'deploy/grafana/dashboards/exchange.json'), 'utf8')) as { panels: Array<{ title: string; targets: Array<{ expr: string }> }> };
    expect(dashboard.panels.length).toBeGreaterThan(20);
    for (const panel of dashboard.panels) {
      for (const target of panel.targets) {
        for (const name of metricsIn(target.expr)) expect(emitted.has(name), `panel "${panel.title}" uses ${name}, which nothing emits`).toBe(true);
      }
    }
  });

  it('the five alerts the plan requires exist, at the thresholds it names', () => {
    const doc = yaml.parse(fs.readFileSync(path.join(root, 'deploy/prometheus/alerts.yml'), 'utf8')) as { groups: Array<{ rules: Array<{ alert: string; expr: string }> }> };
    const by = new Map(doc.groups.flatMap((g) => g.rules).map((r) => [r.alert, r.expr]));
    expect(by.get('DbWorkerLagging')).toMatch(/dbw_lag_seconds > 5/); // worker lag over 5 s
    expect(by.get('EngineDown')).toMatch(/up\{job="engine"\} == 0/); // engine process down
    expect(by.get('EngineInvariantFailure')).toMatch(/engine_invariant_failures_total/); // invariant failure
    expect(by.get('ReconciliationFailing')).toMatch(/reconcile_ok == 0/); // reconciliation failure
    expect(by.get('EngineVolumeAlmostFull')).toMatch(/> 0\.8/); // disk usage over 80% for the engine volume
  });

  it('the engine exports every metric the plan names', () => {
    for (const name of ['engine_seq', 'engine_command_latency_seconds_count', 'engine_queue_depth', 'engine_open_orders', 'engine_invariant_failures_total']) {
      expect(emitted.has(name), name).toBe(true);
    }
  });

  it('knows a made-up metric when it sees one', () => {
    expect(emitted.has('engine_flux_capacitor_total')).toBe(false);
    expect(metricsIn('sum by (job) (rate(http_requests_total{status=~"5.."}[5m])) / on() engine_seq')).toEqual(['http_requests_total', 'engine_seq']);
  });
});
