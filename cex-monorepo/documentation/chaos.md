# Chaos testing

**Status: nothing here has been run.** This is the procedure for Phase 18 step 6 and what each experiment should show. The
"expected" column is what the code is designed to do, worked out by reading it; it is a prediction to check, not a
result. Fill in the results table as runs are done. A run with zero loss and zero drift is the acceptance criterion; a
run that finds a gap is the point of the exercise, and the finding goes in the table.

## Starting a run

```bash
docker compose -f docker-compose.dev.yml up -d            # Postgres and Redis
npm run db:migrate -w @cex/db && npm run db:seed -w @cex/db
npm run build                                             # shared packages
# one terminal each (each reads .env):
npm start -w @cex/engine
npm start -w @cex/db-worker
npm start -w @cex/market-data
npm start -w @cex/ws-server
RATE_LIMIT_IP_PER_SEC=100000 npx tsx --env-file=.env apps/api-gateway/src/index.ts
npm run load:users -- --count 500 --usdt 1000000 --base 5000     # users, funds, and load/users.json
k6 run -e JWT_ACCESS_SECRET=<secret> load/orders.k6.js           # the load; leave it running during the experiment
```

The gateway sends the seeded markets to the engine when it starts, so `SOL_USDT` is open for trading.

Process supervision matters for these tests. The engine and the other workers exit with code 1 when they hit an error they
cannot recover from (a lost Redis connection after its retries, a violated invariant). Run each under something that
restarts it (`pm2`, `systemd`, a `while true` loop for a quick try) or an experiment will end with a stopped process that
is not the thing being tested.

## What "no loss, no drift" means, and how to check it

After each experiment, once the system is quiet and the DB worker has caught up:

1. **Reconcile.** `npm run reconcile` compares the engine's balances (rebuilt read-only from its snapshot and journal) with
   Postgres and checks that every asset still adds up. Exit code 0 is zero drift.
2. **No acknowledged order lost** (Invariant 10). Every order the gateway answered `201` or `202` for must exist. The load
   script gives each order the client id `k6-<vu>-<iteration>`; count what the script reported and what Postgres has:

   ```sql
   SELECT count(*) FROM "Order" WHERE "clientOrderId" LIKE 'k6-%';
   ```

   This must be at least `orders_accepted + orders_pending` from the k6 summary (rejections with `422` create no row;
   `202` orders land once the engine catches up). Fewer rows than acknowledgements is a loss.
3. **No double application.** The same query must not exceed the number of distinct client ids k6 sent. A repeated
   `clientOrderId` returns the original order, so a retry after a crash cannot create a second one.
4. **Streams drained.** `XLEN engine.commands` returns to near zero and `XPENDING engine.commands engine` and
   `XPENDING engine.events dbw` return to zero. `engine.events.dead` stays empty (`XLEN engine.events.dead` is 0).

## The experiments

For each, start the load, wait a minute, do the thing at a random moment, leave it for the stated time, restore, let the
system settle, then run the four checks above.

| # | Kill | How | Down for | Expected (to be verified) |
| - | ---- | --- | -------- | ------------------------- |
| 1 | Engine | `kill -9` the process | 10 s, then restart | Gateway answers `202 PENDING` for commands queued while it was down and `503 ENGINE_BUSY` if the queue passes `MAX_QUEUE_LEN`. On restart the engine loads its newest snapshot, replays the journal, aborts if an invariant fails, then processes anything left pending in `engine.commands`. Commands already journaled but not acknowledged are recognised by `commandId` and answered with their original events. Zero loss, zero drift. |
| 2 | Engine, repeatedly | Kill it five times in a minute | 5 s each | Same as 1, five times over. Snapshots and journal rotation must survive being interrupted. The torn last journal record is truncated, never replayed. |
| 3 | DB worker | `kill -9` | 60 s, then restart | Events pile up in `engine.events`; `dbw_lag_seconds` rises. On restart it reads from its group position and replays; writes are idempotent, so a batch committed but not acknowledged lands on the same rows. Balances in the API are stale during the outage and then catch up. Reconcile passes once lag is zero. |
| 4 | Market data | `kill -9` | 30 s, then restart | Depth and ticker stop updating. On restart it restores its checkpoint and re-reads from there; events it had already counted are ignored by engine sequence. `seq` on depth continues from the checkpoint, clients that saw a gap resync from a snapshot. Trading is unaffected. |
| 5 | WebSocket server | `kill -9` | 30 s, then restart | Clients show "Reconnecting", back off, reconnect and resubscribe; depth resyncs from a fresh snapshot. Trading is unaffected. |
| 6 | Redis | `docker compose stop redis` | 20 s, then start | The engine, DB worker and market-data lose their connection; after the client's retries they exit and need their supervisor. The gateway answers `500`/`503` while Redis is away (rate limiting and the engine queue both need it). Redis runs with AOF (`appendonly yes`), so streams survive the restart; anything in `engine.commands` not yet read is processed afterwards. **Open question:** commands acknowledged by the engine but whose events had not reached the stream when Redis died. The runner commits reply, events and acknowledgement in one `MULTI`, so they are all or nothing. |
| 7 | Postgres | `docker compose stop postgres` | 30 s, then start | **Trading continues**: the engine does not use Postgres, and the gateway skips its advisory balance check and lets cancels through when the client names the market. Reads (`/orders/open`, `/balances`, history) fail with 500. The DB worker's batch fails, it checks the database, finds it down, and stops without dead-lettering anything; on restart it replays from its group position. Reconcile passes once it has caught up. |
| 8 | Gateway | `kill -9` | 10 s, then restart | In-flight requests fail with a connection error and clients retry with the same `clientOrderId`; the engine returns the original order. No order is created twice. |
| 9 | Everything | Stop all, start all in a different order | – | Order should not matter: each process tolerates a missing neighbour and catches up. |

## Results

| Date | # | Load (orders/s) | Result | Zero loss | Zero drift | Notes |
| ---- | - | --------------- | ------ | --------- | ---------- | ----- |
| – | – | – | not yet run | – | – | – |

## Findings fixed while writing this

Working out what each experiment should do turned up two things, both fixed and covered by tests:

- With Postgres down, `POST /order` failed even though the engine was healthy, because the advisory balance check read
  Postgres first. The check is now skipped when the database cannot be reached.
- With Postgres down, `DELETE /order/:id` failed for the same reason (it looks the order up first). It now goes to the
  engine when the client names the market, and otherwise answers `503` asking for it.
