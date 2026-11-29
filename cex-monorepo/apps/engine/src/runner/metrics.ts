import { Counter, Gauge, Histogram, type Registry } from '@cex/metrics';
import type { EngineState } from '../engine/index.js';

export type CommandResult = 'applied' | 'replayed' | 'rejected' | 'malformed';

/**
 * The engine's Prometheus metrics (Phase 19 step 6). The runner reports into this; reading `state` happens at scrape
 * time, so nothing here slows the matching path beyond one histogram observation per command.
 */
export class EngineMetrics {
  readonly commands: Counter;
  readonly latency: Histogram;
  readonly invariantFailures: Counter;
  readonly invariantChecks: Counter;
  private readonly queueDepth: Gauge;
  private readonly lastCheck: Gauge;
  private queued = 0;
  private lastCheckAt = 0;

  constructor(registry: Registry, state: EngineState, journaled?: () => number) {
    registry.gauge('engine_seq', 'Sequence number of the last event the engine produced.').collect(() => Number(state.seq));
    registry.gauge('engine_open_orders', 'Orders resting in all books.').collect(() => {
      let open = 0;
      for (const market of state.markets.values()) open += market.book.size;
      return open;
    });
    registry.gauge('engine_markets', 'Markets the engine knows.').collect(() => state.markets.size);
    registry.gauge('engine_idempotency_entries', 'Entries in the idempotency window.').collect(() => state.idempotency.size);
    if (journaled) registry.gauge('engine_journal_records', 'Commands written to the journal since the data directory was created.').collect(journaled);
    this.queueDepth = registry.gauge('engine_queue_depth', 'Commands waiting in engine.commands.').collect(() => this.queued);
    this.commands = registry.counter('engine_commands_total', 'Commands handled, by outcome.');
    this.latency = registry.histogram('engine_command_latency_seconds', 'Time to process one command, from decode to reply.');
    this.invariantFailures = registry.counter('engine_invariant_failures_total', 'Times a runtime invariant check failed. Any increase is an emergency: the engine stops.');
    this.invariantChecks = registry.counter('engine_invariant_checks_total', 'Runtime invariant checks run.');
    this.lastCheck = registry.gauge('engine_last_invariant_check_timestamp_seconds', 'When the last runtime invariant check finished.').collect(() => this.lastCheckAt);
  }

  command(result: CommandResult, seconds: number | null): void {
    this.commands.inc({ result });
    if (seconds !== null) this.latency.observe(seconds);
  }

  setQueueDepth(length: number): void {
    this.queued = length;
  }

  checkFinished(ok: boolean, nowMs: number): void {
    this.invariantChecks.inc();
    if (!ok) this.invariantFailures.inc();
    this.lastCheckAt = nowMs / 1000;
  }

  /** Exposed so tests can read what a scrape would see. */
  get queueDepthGauge(): Gauge { return this.queueDepth; }
  get lastCheckGauge(): Gauge { return this.lastCheck; }
}
