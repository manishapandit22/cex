# Performance figures

Measured numbers only. Each entry says what was run, on what, and what it does not cover.

## WebSocket fan-out (Phase 13)

**Target:** 5,000 concurrent clients receive depth with p99 under 250 ms.
**Status: not met, not yet measured at 5,000.** The largest run so far is 1,000 clients.

Run with `npx tsx apps/ws-server/scripts/load.ts <clients> <frames> <framesPerSecond>`. The script starts the real
server (`ws`, compression off), opens that many real WebSocket clients in waves of 100, subscribes each to
`depth@SOL_USDT`, then pushes depth frames through the hub as if they had arrived from Redis. Latency is the time
from handing a frame to the hub until a client has received and parsed it.

| Clients | Frames | Delivered | p50 | p99 | max | Process RSS |
| ------: | -----: | --------: | --: | --: | --: | ----------: |
| 500 | 20 at 10/s | 10,000 / 10,000 | 53.6 ms | 75.7 ms | 78.3 ms | 98 MB |
| 1,000 | 20 at 10/s | 20,000 / 20,000 | 98.3 ms | 135.4 ms | 138.9 ms | 117 MB |

Machine: Windows 11, Node 24.11, 8 GB RAM with about 0.7 GB free at the time, one process doing everything.

What these numbers do and do not show:

- No frame was lost or reordered at either size.
- Latency grows roughly in proportion to the client count, so 5,000 clients on this setup would very likely be
  over 250 ms. That is a forecast from two points, not a measurement.
- The server and every client share **one Node event loop**, so the clients' own JSON parsing is counted in the
  latency. A real deployment with clients elsewhere would look better; how much better is unknown.
- The Redis hop (market-data publishing to the WS server) is **not** included; frames enter at the hub.
- 5,000 clients were not attempted here because the machine did not have the free memory for them.

To close this item: run the script against a deployed server from a separate load machine (or k6) with 5,000
clients and record the result here.
