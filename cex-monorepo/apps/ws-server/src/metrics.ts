/** Step 7: connections now, and messages sent to clients since start. */
export class Metrics {
  connections = 0;
  messagesOut = 0;

  /** Prometheus text exposition format. */
  render(): string {
    return [
      '# TYPE ws_connections gauge', `ws_connections ${this.connections}`,
      '# TYPE ws_messages_out_total counter', `ws_messages_out_total ${this.messagesOut}`,
      '',
    ].join('\n');
  }
}
