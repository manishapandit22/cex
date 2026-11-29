import { describe, expect, it } from 'vitest';
import { Counter, DEFAULT_BUCKETS, Gauge, Histogram, Registry, registerProcessMetrics, serveMetrics } from './index.js';

describe('Counter', () => {
  it('renders HELP and TYPE, then one line per label set in a stable order', () => {
    const counter = new Counter('http_requests_total', 'Requests served.');
    counter.inc({ method: 'POST', status: '201' });
    counter.inc({ status: '200', method: 'GET' }, 2);
    counter.inc({ method: 'GET', status: '200' });
    expect(counter.render()).toBe([
      '# HELP http_requests_total Requests served.',
      '# TYPE http_requests_total counter',
      'http_requests_total{method="GET",status="200"} 3',
      'http_requests_total{method="POST",status="201"} 1',
      '',
    ].join('\n'));
    expect(counter.get({ method: 'GET', status: '200' })).toBe(3);
    expect(counter.get({ method: 'PUT' })).toBe(0);
  });

  it('exports 0 before anything happens, so an alert on increase() has a series from the start', () => {
    expect(new Counter('engine_invariant_failures_total', 'x').samples()).toEqual(['engine_invariant_failures_total 0']);
  });

  it('never goes down', () => {
    const counter = new Counter('c_total', 'x');
    expect(() => counter.inc({}, -1)).toThrow(/cannot go down/);
    expect(() => counter.inc({}, Number.NaN)).toThrow();
    counter.inc({}, 0);
    expect(counter.get()).toBe(0);
  });

  it('escapes label values, and refuses bad names', () => {
    const counter = new Counter('c_total', 'x');
    counter.inc({ path: 'a"b\\c\nd' });
    expect(counter.samples()[0]).toBe('c_total{path="a\\"b\\\\c\\nd"} 1');
    expect(() => counter.inc({ 'bad-name': '1' })).toThrow(/Invalid label/);
    expect(() => counter.inc({ __internal: '1' })).toThrow(/Invalid label/);
    expect(() => counter.inc({ le: '1' })).toThrow(/reserved/);
    expect(() => new Counter('1bad', 'x')).toThrow(/Invalid metric name/);
    expect(() => new Counter('has space', 'x')).toThrow(/Invalid metric name/);
  });
});

describe('Gauge', () => {
  it('sets, raises and lowers, per label set', () => {
    const gauge = new Gauge('ws_connections', 'Open connections.');
    gauge.inc();
    gauge.inc(2);
    gauge.dec();
    gauge.set(10, { node: 'a' });
    expect(gauge.samples()).toEqual(['ws_connections 2', 'ws_connections{node="a"} 10']);
    expect(new Gauge('g', 'x').samples()).toEqual(['g 0']);
  });

  it('reads its value when it is scraped, if given a collector', () => {
    let seq = 5;
    const gauge = new Gauge('engine_seq', 'x').collect(() => seq);
    expect(gauge.samples()).toEqual(['engine_seq 5']);
    seq = 9;
    expect(gauge.samples()).toEqual(['engine_seq 9']);
  });

  it('writes NaN and infinity the way Prometheus spells them', () => {
    expect(new Gauge('a', 'x').collect(() => Number.NaN).samples()).toEqual(['a NaN']);
    expect(new Gauge('b', 'x').collect(() => Number.POSITIVE_INFINITY).samples()).toEqual(['b +Inf']);
    expect(new Gauge('c', 'x').collect(() => Number.NEGATIVE_INFINITY).samples()).toEqual(['c -Inf']);
  });
});

describe('Histogram', () => {
  it('counts cumulatively per bucket, with +Inf, sum and count', () => {
    const histogram = new Histogram('latency_seconds', 'Latency.', [0.1, 1, 10]);
    for (const value of [0.05, 0.1, 0.5, 5, 50]) histogram.observe(value);
    expect(histogram.samples()).toEqual([
      'latency_seconds_bucket{le="0.1"} 2', // 0.05 and 0.1 (a bound is inclusive)
      'latency_seconds_bucket{le="1"} 3',
      'latency_seconds_bucket{le="10"} 4',
      'latency_seconds_bucket{le="+Inf"} 5',
      'latency_seconds_sum 55.65',
      'latency_seconds_count 5',
    ]);
  });

  it('keeps a series per label set, with le added to the others', () => {
    const histogram = new Histogram('d_seconds', 'x', [1]);
    histogram.observe(0.5, { route: '/a' });
    histogram.observe(2, { route: '/b' });
    expect(histogram.samples()).toContain('d_seconds_bucket{le="1",route="/a"} 1');
    expect(histogram.samples()).toContain('d_seconds_bucket{le="+Inf",route="/b"} 1');
    expect(histogram.samples()).toContain('d_seconds_count{route="/b"} 1');
  });

  it('ignores NaN, and rejects bad bucket lists', () => {
    const histogram = new Histogram('h', 'x', [1]);
    histogram.observe(Number.NaN);
    expect(histogram.samples()).toEqual([]);
    expect(() => new Histogram('h', 'x', [])).toThrow(/at least one/);
    expect(() => new Histogram('h', 'x', [1, 1])).toThrow(/strictly increasing/);
    expect(() => new Histogram('h', 'x', [2, 1])).toThrow(/strictly increasing/);
    expect(DEFAULT_BUCKETS).toEqual([...DEFAULT_BUCKETS].sort((a, b) => a - b));
  });

  it('times a block', () => {
    const histogram = new Histogram('t_seconds', 'x');
    const done = histogram.startTimer({ op: 'x' });
    const seconds = done();
    expect(seconds).toBeGreaterThanOrEqual(0);
    expect(seconds).toBeLessThan(1);
    expect(histogram.samples().at(-1)).toBe('t_seconds_count{op="x"} 1');
  });
});

describe('Registry', () => {
  it('renders every metric, and a name can be used once', () => {
    const registry = new Registry();
    registry.counter('a_total', 'A.').inc();
    registry.gauge('b', 'B.').set(2);
    registry.histogram('c_seconds', 'C.', [1]).observe(0.5);
    const text = registry.render();
    expect(text).toMatch(/# TYPE a_total counter\na_total 1\n/);
    expect(text).toMatch(/# TYPE b gauge\nb 2\n/);
    expect(text).toMatch(/# TYPE c_seconds histogram\n.*c_seconds_bucket\{le="1"\} 1/s);
    expect(text.endsWith('\n')).toBe(true);
    expect(() => registry.counter('a_total', 'again')).toThrow(/already registered/);
    expect(() => registry.gauge('a_total', 'again')).toThrow(/already registered/);
  });

  it('escapes newlines and backslashes in help text', () => {
    expect(new Gauge('g', 'two\nlines \\ here').render().split('\n')[0]).toBe('# HELP g two\\nlines \\\\ here');
  });
});

describe('process metrics and the server', () => {
  it('registers memory, CPU, uptime and event-loop delay', () => {
    const registry = new Registry();
    registerProcessMetrics(registry);
    const text = registry.render();
    for (const name of ['process_resident_memory_bytes', 'process_heap_used_bytes', 'process_cpu_seconds_total', 'process_uptime_seconds', 'nodejs_eventloop_delay_p99_seconds']) {
      expect(text, name).toMatch(new RegExp(`^${name} [0-9.e+-]+$`, 'm'));
    }
    expect(Number(/^process_resident_memory_bytes (\S+)$/m.exec(text)![1])).toBeGreaterThan(1_000_000);
  });

  it('serves /metrics as Prometheus text, /healthz by the health check, and 404 for the rest', async () => {
    const registry = new Registry();
    registry.counter('served_total', 'x').inc({}, 3);
    let healthy = true;
    const server = await serveMetrics(registry, 0, () => healthy);
    try {
      const metrics = await fetch(`http://127.0.0.1:${server.port}/metrics`);
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
      expect(await metrics.text()).toContain('served_total 3');
      expect((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status).toBe(200);
      healthy = false;
      const sick = await fetch(`http://127.0.0.1:${server.port}/healthz`);
      expect(sick.status).toBe(503);
      expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('answers 500 rather than hanging when a health check throws', async () => {
    const server = await serveMetrics(new Registry(), 0, () => { throw new Error('boom'); });
    try {
      expect((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status).toBe(500);
    } finally {
      await server.close();
    }
  });
});
