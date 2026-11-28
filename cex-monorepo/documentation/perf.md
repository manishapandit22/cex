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

## Order flow under load (Phase 18)

**Target:** 3,000 orders per second for 10 minutes from 500 users; record gateway p50/p95/p99, engine CPU, queue length and DB
worker lag. **Status: not run.** k6 is not installed here and the stack needs Docker.

The script is `load/orders.k6.js` (steps in its header). Two things stood in the way of a single-machine run and were
fixed so it can happen:

- The gateway limits each address to 100 requests a second, so one load generator would be answered with `429`.
  `RATE_LIMIT_IP_PER_SEC` (and `RATE_LIMIT_ORDERS_PER_SEC`) now set these limits; the defaults are unchanged.
- Sign-up and sign-in are limited to 5 a minute per address. `npm run load:users` creates and funds the users directly and
  writes their ids to `load/users.json`; the script then mints its own access tokens. Authentication cost is therefore
  **not** in the order latency it reports.

| Date | Orders/s | Duration | p50 | p95 | p99 | Failures | Engine CPU | Max queue | Worker lag |
| ---- | -------- | -------- | --- | --- | --- | -------- | ---------- | --------- | ---------- |
| – | – | – | not yet run | – | – | – | – | – | – |

## Engine throughput, measured

What has been measured, in process, with no network and no persistence (so an upper bound, not a promise):

- The in-process benchmark asks for 100,000 orders a second. On this development machine (Windows 11, 8 GB RAM, other
  programs running) it reached about 53,000 to 66,000, so that assertion fails here. It has not been run on a quieter or
  faster machine.
- The fuzz run processes 1,000,000 commands across four seeds in about a minute with every invariant checked after every
  command, about 15,000 commands a second including the checks.
