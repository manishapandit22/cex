import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { Hub, type Socket } from './hub.js';

export interface WsServerOptions {
  port: number;
  hub: Hub;
  /** Step 7: server ping interval. Two missed pongs close the connection. */
  heartbeatMs?: number;
  /** Largest message a client may send. Subscription messages are tiny. */
  maxPayload?: number;
}

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

function adapt(ws: WebSocket): Socket {
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    ping: () => ws.ping(),
    get bufferedAmount() { return ws.bufferedAmount; },
  };
}

/** `ws` on /ws with compression off, plus /health and /metrics on the same port. */
export async function startWsServer(options: WsServerOptions): Promise<RunningServer> {
  const { hub } = options;
  const server = http.createServer((request, response) => {
    if (request.url === '/health') {
      response.end('ok');
    } else if (request.url === '/metrics') {
      response.setHeader('content-type', 'text/plain; version=0.0.4');
      response.end(hub.metrics.render());
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false, maxPayload: options.maxPayload ?? 4096 });

  wss.on('connection', (ws) => {
    const connection = hub.connect(adapt(ws));
    ws.on('message', (data, isBinary) => {
      if (isBinary) ws.close(1003, 'text only');
      else hub.onMessage(connection, data.toString('utf8'));
    });
    ws.on('pong', () => hub.onPong(connection));
    ws.on('close', () => hub.disconnect(connection));
    ws.on('error', () => ws.terminate());
  });

  const heartbeat = setInterval(() => hub.heartbeat(), options.heartbeatMs ?? 20_000);
  await new Promise<void>((resolve) => server.listen(options.port, resolve));
  const address = server.address();

  return {
    port: typeof address === 'object' && address ? address.port : options.port,
    async close() {
      clearInterval(heartbeat);
      hub.closeAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
