/**
 * Fan-out load test: N real WebSocket clients subscribe to depth@SOL_USDT, then depth frames are pushed through
 * the hub as if they had arrived from Redis. Latency is publish-to-receipt on one machine, so it measures the
 * server's fan-out and the socket path, not the Redis hop or a real network.
 *
 *   npx tsx apps/ws-server/scripts/load.ts [clients=1000] [frames=30] [framesPerSecond=10]
 */
import WebSocket from 'ws';
import { CHAN, type DepthSnapshot } from '@cex/types';
import { Hub } from '../src/hub.js';
import { startWsServer } from '../src/server.js';

const clients = Number(process.argv[2] ?? 1000);
const frames = Number(process.argv[3] ?? 30);
const rate = Number(process.argv[4] ?? 10);
const market = 'SOL_USDT';

const hub = new Hub(
  { subscribe: () => undefined, unsubscribe: () => undefined },
  { depth: async (): Promise<DepthSnapshot | null> => ({ market, seq: 0, bids: [['100', '1']], asks: [['101', '1']] }), ticker: async () => null },
  { verifyToken: () => null, maxMessagesPerSecond: 1000 },
);
const server = await startWsServer({ port: 0, hub, heartbeatMs: 3_600_000 });

const sockets: WebSocket[] = [];
const sentAt = new Map<number, number>();
const latencies: number[] = [];
let delivered = 0;
let ready = 0;

const connectStart = Date.now();
const WAVE = 100; // connections opened at once; a real fleet ramps up too, and one burst overflows the listen backlog
for (let from = 0; from < clients; from += WAVE) {
  const target = Math.min(clients, from + WAVE);
  await new Promise<void>((resolve, reject) => {
    for (let i = from; i < target; i += 1) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { perMessageDeflate: false });
      sockets.push(ws);
      ws.on('error', reject);
      ws.on('open', () => ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: [`depth@${market}`] })));
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as { e: string; seq?: number };
        if (frame.e === 'depthSnapshot') {
          ready += 1;
          if (ready === target) resolve();
        } else if (frame.e === 'depthUpdate') {
          latencies.push(performance.now() - sentAt.get(frame.seq!)!);
          delivered += 1;
        }
      });
    }
  });
}
const connectMs = Date.now() - connectStart;

for (let seq = 1; seq <= frames; seq += 1) {
  sentAt.set(seq, performance.now());
  hub.onChannelMessage(CHAN.depth(market), JSON.stringify({ e: 'depthUpdate', seq, s: market, b: [['100', String(seq)]], a: [] }));
  await new Promise((resolve) => setTimeout(resolve, 1000 / rate));
}
const deadline = Date.now() + 15_000;
while (delivered < clients * frames && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));

latencies.sort((a, b) => a - b);
const at = (p: number): number => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? NaN;
const rss = Math.round(process.memoryUsage().rss / 1024 / 1024);
console.log(JSON.stringify({
  clients, frames, framesPerSecond: rate, connectSeconds: connectMs / 1000,
  expected: clients * frames, delivered, lost: clients * frames - delivered,
  latencyMs: { p50: +at(0.5).toFixed(2), p99: +at(0.99).toFixed(2), max: +at(1).toFixed(2) },
  rssMb: rss,
}, null, 2));

for (const ws of sockets) ws.terminate();
await server.close();
process.exit(0);
