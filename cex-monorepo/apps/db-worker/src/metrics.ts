/** The three metrics from Phase 11 step 5, plus the dead-letter count the alert is raised on. */
export class Metrics {
  lagSeconds = 0;
  lastBatchSize = 0;
  eventsTotal = 0;
  deadTotal = 0;
  /** engineSeq of the newest event projected. Compared with engine_seq it is the lag in events: zero when caught up, growing when stuck. */
  lastEngineSeq = 0;

  /** Prometheus text exposition format. */
  render(): string {
    return [
      '# TYPE dbw_lag_seconds gauge', `dbw_lag_seconds ${this.lagSeconds}`,
      '# TYPE dbw_batch_size gauge', `dbw_batch_size ${this.lastBatchSize}`,
      '# TYPE dbw_events_total counter', `dbw_events_total ${this.eventsTotal}`,
      '# TYPE dbw_dead_events_total counter', `dbw_dead_events_total ${this.deadTotal}`,
      '# TYPE dbw_last_engine_seq gauge', `dbw_last_engine_seq ${this.lastEngineSeq}`,
      '',
    ].join('\n');
  }
}
