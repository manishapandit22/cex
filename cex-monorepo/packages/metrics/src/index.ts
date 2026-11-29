import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * A small Prometheus client: counters, gauges and histograms rendered in the text exposition format (version 0.0.4).
 * Written here rather than imported because the services need only these three types and a server, and a fixed,
 * readable format is easier to test than a dependency.
 */

export type Labels = Record<string, string>;

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const escapeValue = (value: string): string => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const escapeHelp = (value: string): string => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

/** `{a="1",b="2"}` with names in a fixed order, so the same labels always make the same series. */
function labelText(labels: Labels, extra?: Labels): string {
  const all = { ...labels, ...extra };
  const keys = Object.keys(all).sort();
  return keys.length === 0 ? '' : `{${keys.map((key) => `${key}="${escapeValue(all[key] as string)}"`).join(',')}}`;
}

function checkLabels(labels: Labels): void {
  for (const key of Object.keys(labels)) {
    if (!LABEL.test(key) || key.startsWith('__')) throw new Error(`Invalid label name "${key}".`);
    if (key === 'le') throw new Error('The label name "le" is reserved for histogram buckets.');
  }
}

const formatNumber = (value: number): string => {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  return String(value);
};

abstract class Metric {
  constructor(readonly name: string, readonly help: string, readonly type: 'counter' | 'gauge' | 'histogram') {
    if (!NAME.test(name)) throw new Error(`Invalid metric name "${name}".`);
  }

  /** The sample lines (no HELP/TYPE header). */
  abstract samples(): string[];

  render(): string {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${this.type}`, ...this.samples()];
    return `${lines.join('\n')}\n`;
  }
}

/** Only goes up. A restart resets it to zero, which `rate()` and `increase()` expect. */
export class Counter extends Metric {
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  constructor(name: string, help: string) {
    super(name, help, 'counter');
  }

  inc(labels: Labels = {}, amount = 1): void {
    if (!(amount >= 0)) throw new Error(`A counter cannot go down (got ${amount}).`);
    checkLabels(labels);
    const key = labelText(labels);
    const entry = this.values.get(key);
    if (entry) entry.value += amount;
    else this.values.set(key, { labels, value: amount });
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelText(labels))?.value ?? 0;
  }

  samples(): string[] {
    // A counter with no samples yet still exports 0, so alerts on `increase()` have a series to start from.
    if (this.values.size === 0) return [`${this.name} 0`];
    return [...this.values].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => `${this.name}${key} ${formatNumber(entry.value)}`);
  }
}

/** A value that goes up and down; or one read on demand with `collect`. */
export class Gauge extends Metric {
  private readonly values = new Map<string, { labels: Labels; value: number }>();
  private collector: (() => number) | undefined;

  constructor(name: string, help: string) {
    super(name, help, 'gauge');
  }

  set(value: number, labels: Labels = {}): void {
    checkLabels(labels);
    this.values.set(labelText(labels), { labels, value });
  }

  inc(amount = 1, labels: Labels = {}): void {
    checkLabels(labels);
    const key = labelText(labels);
    const entry = this.values.get(key);
    if (entry) entry.value += amount;
    else this.values.set(key, { labels, value: amount });
  }

  dec(amount = 1, labels: Labels = {}): void {
    this.inc(-amount, labels);
  }

  /** The gauge's value is whatever this returns when the metrics are read. */
  collect(read: () => number): this {
    this.collector = read;
    return this;
  }

  samples(): string[] {
    if (this.collector) return [`${this.name} ${formatNumber(this.collector())}`];
    if (this.values.size === 0) return [`${this.name} 0`];
    return [...this.values].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => `${this.name}${key} ${formatNumber(entry.value)}`);
  }
}

/** Seconds, from sub-millisecond up to ten seconds. */
export const DEFAULT_BUCKETS = [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface Series { labels: Labels; counts: number[]; sum: number; count: number; }

export class Histogram extends Metric {
  private readonly series = new Map<string, Series>();
  readonly buckets: number[];

  constructor(name: string, help: string, buckets: number[] = DEFAULT_BUCKETS) {
    super(name, help, 'histogram');
    if (buckets.length === 0) throw new Error('A histogram needs at least one bucket.');
    for (let i = 1; i < buckets.length; i += 1) if (!((buckets[i] as number) > (buckets[i - 1] as number))) throw new Error('Histogram buckets must be strictly increasing.');
    this.buckets = [...buckets];
  }

  observe(value: number, labels: Labels = {}): void {
    if (Number.isNaN(value)) return;
    checkLabels(labels);
    const key = labelText(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { labels, counts: new Array<number>(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(key, entry);
    }
    // Stored per bucket and made cumulative on output: one increment per observation.
    const index = this.buckets.findIndex((bound) => value <= bound);
    if (index !== -1) entry.counts[index] = (entry.counts[index] as number) + 1;
    entry.sum += value;
    entry.count += 1;
  }

  /** Time something: `const done = histogram.startTimer(); ...; done();` Returns the seconds taken. */
  startTimer(labels: Labels = {}): () => number {
    const started = process.hrtime.bigint();
    return () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      this.observe(seconds, labels);
      return seconds;
    };
  }

  samples(): string[] {
    const lines: string[] = [];
    for (const [, entry] of [...this.series].sort(([a], [b]) => (a < b ? -1 : 1))) {
      let cumulative = 0;
      this.buckets.forEach((bound, i) => {
        cumulative += entry.counts[i] as number;
        lines.push(`${this.name}_bucket${labelText(entry.labels, { le: formatNumber(bound) })} ${cumulative}`);
      });
      lines.push(`${this.name}_bucket${labelText(entry.labels, { le: '+Inf' })} ${entry.count}`);
      lines.push(`${this.name}_sum${labelText(entry.labels)} ${formatNumber(entry.sum)}`);
      lines.push(`${this.name}_count${labelText(entry.labels)} ${entry.count}`);
    }
    return lines;
  }
}

export interface Renderable { render(): string; }

/** Holds a service's metrics and renders them all. A name can be registered once. */
export class Registry implements Renderable {
  private readonly metrics = new Map<string, Metric>();

  private add<T extends Metric>(metric: T): T {
    if (this.metrics.has(metric.name)) throw new Error(`Metric ${metric.name} is already registered.`);
    this.metrics.set(metric.name, metric);
    return metric;
  }

  counter(name: string, help: string): Counter { return this.add(new Counter(name, help)); }
  gauge(name: string, help: string): Gauge { return this.add(new Gauge(name, help)); }
  histogram(name: string, help: string, buckets?: number[]): Histogram { return this.add(new Histogram(name, help, buckets)); }

  render(): string {
    return [...this.metrics.values()].map((metric) => metric.render()).join('');
  }
}

/** Memory, CPU, uptime and event-loop delay, the same names Prometheus' own Node client uses where they overlap. */
export function registerProcessMetrics(registry: Registry): void {
  const started = Date.now();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  registry.gauge('process_resident_memory_bytes', 'Resident memory of the process.').collect(() => process.memoryUsage().rss);
  registry.gauge('process_heap_used_bytes', 'V8 heap in use.').collect(() => process.memoryUsage().heapUsed);
  registry.gauge('process_cpu_seconds_total', 'User and system CPU time used by the process.').collect(() => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1e6;
  });
  registry.gauge('process_uptime_seconds', 'Seconds since the process started.').collect(() => (Date.now() - started) / 1000);
  registry.gauge('nodejs_eventloop_delay_p99_seconds', 'p99 delay of the event loop since the last reading.').collect(() => {
    const seconds = Number.isFinite(loop.percentile(99)) ? loop.percentile(99) / 1e9 : 0;
    loop.reset();
    return seconds;
  });
}

export interface MetricsServer { port: number; close(): Promise<void>; }

/**
 * Serves `/metrics` (the text format) and `/healthz` on a port that is never published outside the private network.
 * `healthy` decides the health answer; without it the service is healthy while it is answering.
 */
export async function serveMetrics(source: Renderable, port: number, healthy: () => boolean | Promise<boolean> = () => true): Promise<MetricsServer> {
  const server = http.createServer((request, response) => {
    void (async () => {
      try {
        if (request.url === '/metrics') {
          response.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
          response.end(source.render());
        } else if (request.url === '/healthz') {
          const ok = await healthy();
          response.statusCode = ok ? 200 : 503;
          response.end(ok ? 'ok' : 'unhealthy');
        } else {
          response.statusCode = 404;
          response.end();
        }
      } catch {
        response.statusCode = 500;
        response.end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, resolve); });
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}
