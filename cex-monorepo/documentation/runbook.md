# Operations runbook

**Status of this document.** The stack in `docker-compose.yml` has **never been started**: no Docker daemon was available
where it was written. What *has* been verified is called out as such; everything else is a procedure written from the code and
the configuration, to be proven by doing it. Section 9 is the drill that proves it. Until a drill has passed on a real stack,
treat the restore procedures as untested.

What was exercised, without Docker:

| Verified | How |
| -------- | --- |
| Engine backup, wipe, restore gives the identical state, with matching balances and conservation holding | `apps/engine/src/persistence/backup.test.ts` |
| Backups detect a flipped byte, a missing, truncated or extra file, and a restore refuses a damaged backup | same |
| Replaying the journal brings a behind (restored) projection to a byte-identical match, and reconciliation then shows zero drift | `apps/db-worker/src/catch-up.test.ts` |
| Market data can be seeded from the engine's books and then follows new events | `apps/market-data/src/market-data.test.ts` |
| `docker compose config` accepts the file; only Nginx (80, 443) and Grafana (loopback) publish ports; the internal network has no route out; each secret reaches only the services that use it | `docker compose config`, inspected |
| Every service builds to plain JavaScript and starts (stopping at missing configuration) | `npm run build`, then run each entry point |
| The web app's standalone server runs from a relocated copy of its output | built and started |
| Each alert and dashboard panel names only metrics that something really emits | `packages/metrics/src/contract.test.ts` |

Not verified: building any image, starting any container, Nginx's configuration (`nginx -t`), Prometheus rules (`promtool`),
anything touching real Postgres or Redis, the Postgres dump and restore, the shell scripts' behaviour (they pass `sh -n`
only), and the whole-stack restore.

## 1. What runs, and what is reachable

```
internet --> nginx (80, 443) --> api-gateway :4000     /api/
                             --> ws-server   :8080     /ws
                             --> web         :3000     everything else
                  (private network, no route to the internet)
 engine  db-worker  market-data  postgres  redis  prometheus  alertmanager  node-exporter  grafana
 engine-backup  pg-backup  reconcile  (init-volumes and migrate run once)
```

Only Nginx publishes ports to the world. Grafana publishes to **127.0.0.1:3001** only; reach it from the server or with
`ssh -L 3001:127.0.0.1:3001 <host>`. Metrics ports (9100 to 9103) are never published. The services that may call out
(backup upload, alert notifications) are the only ones on the `egress` network.

## 2. First install

1. `cp .env.production.example .env.production` and fill it in. Generate each secret with `openssl rand -hex 32`. The file is
   git-ignored; keep it out of every backup of the repository, and store a copy in a secrets manager.
2. A certificate: for a trial, `sh deploy/make-dev-cert.sh` (self-signed). For real use, a certificate from a public authority;
   set `TLS_CERT_DIR` to the directory holding `fullchain.pem` and `privkey.pem`.
3. `docker compose run --rm --no-deps nginx nginx -t` to check the Nginx configuration (never done yet).
4. `docker compose --env-file .env.production up -d --build`. The order is handled by health checks: Postgres and Redis, then
   the migration, then the engine, then everything that needs it.
5. Seed once on a new install (markets SOL_USDT and BTC_USDT, assets, and the admin account `admin@cex.local`):
   `docker compose run --rm migrate npx tsx packages/db/prisma/seed.ts`
   The gateway sends every market in Postgres to the engine when it starts, so after seeding, restart it once:
   `docker compose restart api-gateway`.
6. Sign in as the admin and change nothing yet; then rotate the seeded admin password (section 7: there is no change-password
   screen).
7. Point `ALERT` receivers somewhere real: `deploy/prometheus/alertmanager.yml` ships sending alerts **nowhere**.
8. Set `BACKUP_UPLOAD_COMMAND` so backups leave the machine (section 8).
9. Check: `docker compose ps` shows everything healthy; Grafana's "Exchange overview" shows data; the Prometheus targets page
   (`docker compose exec prometheus wget -qO- localhost:9090/api/v1/targets`) shows every job up.

## 3. Everyday operation

- **Status:** `docker compose ps`; Grafana "Exchange overview"; `docker compose logs -f --tail=100 <service>`.
- **Stopping the engine** gives it 45 seconds to finish the batch, write a snapshot and close the journal. Use
  `docker compose stop engine`, never `kill -9` or `docker rm -f`. A crash is recoverable (the journal), but a clean stop is cheaper.
- **Deploying a new version:** `git pull && docker compose --env-file .env.production up -d --build`. The migration runs first and
  the apps wait for it. Migrations must be backwards compatible with the version still running, because the old gateway
  keeps serving until its replacement is healthy.
- **A service is unhealthy or crash-looping:** read its logs first. The engine refuses to start if what it recovers breaks an
  invariant (section 5); do not clear the data to make it start.

## 4. Alerts and what to do

| Alert | Means | First steps |
| ----- | ----- | ----------- |
| `EngineDown` | No orders are being matched | `docker compose ps engine`, `logs engine`. A crash recovers by itself on restart. If it keeps failing, section 5. |
| `EngineInvariantFailure` | The engine's own check found state that does not add up and **stopped itself** | Section 5. Do not just restart. |
| `DbWorkerLagging` | Postgres (balances, order history in the API) is behind | `logs db-worker`; is Postgres up? A stuck worker with a poison event moves it to `engine.events.dead` after 3 tries. Restarting is safe: its writes are idempotent. |
| `ReconciliationFailing` | Engine and Postgres disagree, or the daily check stopped | Section 6. |
| `EngineVolumeAlmostFull` | The disk holding the journal is over 80% | Check `engine-backups` is not on the same disk, prune old snapshots only via the engine (it keeps 3), grow the volume. If it fills, the engine cannot journal and stops. |
| `EngineBackupStale`, `DatabaseBackupStale` | No verified backup recently | `logs engine-backup` / `logs pg-backup`; is the upload command failing? |
| `ServiceDown`, `GatewayServerErrors`, `GatewaySlow`, `EngineQueueBacklog`, `EngineProcessingSlow`, `MarketDataBehind`, `DeadEventsAppearing` | See the alert text | Grafana panel of the same name; logs. |

## 5. An invariant failure

The engine checks conservation, lock consistency and every order book once a minute (and replays them on startup), and stops
if any fails: state that is wrong must not keep matching orders. The metric `engine_invariant_failures_total` goes above zero.

1. **Do not** restart in a loop, delete the data directory, or restore over it. The corrupt state is evidence.
2. `docker compose logs engine` for the failing check and the engine sequence. Keep a copy of the data directory:
   `docker run --rm -v cex_engine-data:/d -v "$PWD":/out alpine tar czf /out/engine-data-evidence.tgz -C /d .`
3. Run the fuzz and persistence checks on the same build to see whether it is code (`npm run fuzz -w @cex/engine`).
4. To recover, restore the newest backup taken *before* the failure (section 9, scenario B) and accept losing what came after;
   that loss is at most 15 minutes of commands. Tell users.

## 6. Reconciliation

`reconcile` runs daily (`RECONCILE_INTERVAL_SECONDS`): it rebuilds the engine's balances read-only from the snapshot and journal,
reads Postgres, and compares every user and asset, collected fees, and the sum per asset against deposits minus withdrawals.
It looks five times, five seconds apart: only a difference that is still there on every look counts, because the projection
can trail the engine by moments. Run it by hand:

```bash
docker compose run --rm --entrypoint npx reconcile tsx scripts/reconcile.ts
```

- **Postgres behind the engine** (after a Postgres restore, or a long DB worker outage that the stream no longer covers):
  `docker compose run --rm --entrypoint npx reconcile tsx scripts/project-catch-up.ts --dry-run`, then without `--dry-run`.
  It re-runs the engine's journal and writes every missing event; it is safe to repeat. It can only reach back as far as the
  engine's retained snapshots (the newest three) and the journal after them. With `SNAPSHOT_EVERY_N=100000` that is a few hundred
  thousand commands; if Postgres is older than that, the tool says so and exits 1.
- **The engine does not add up** (`ENGINE CONSERVATION BROKEN`): section 5.
- **Postgres does not add up but the engine does:** the projection is wrong. Run the catch-up; if it persists, `dbw:rebuild` empties
  the projection and the worker re-reads `engine.events` (only what the stream still holds, 7 days).

## 7. Rotating secrets

| Secret | Used by | How to rotate |
| ------ | ------- | ------------- |
| `JWT_ACCESS_SECRET` | api-gateway (signs and checks), ws-server (checks) | Change it in `.env.production`, then `docker compose up -d api-gateway ws-server`. Every access token (15 minutes) becomes invalid at once; browsers refresh silently with their refresh cookie, so users are not signed out. There is no overlap period: for a moment requests carrying an old token get 401 and retry. |
| `JWT_REFRESH_SECRET` | **nothing** | The config schema requires it but no code reads it: refresh tokens are random values stored hashed (SHA-256) in Postgres. There is nothing to rotate. To sign everyone out: `UPDATE "RefreshToken" SET "revokedAt" = now() WHERE "revokedAt" IS NULL;` |
| `POSTGRES_PASSWORD` | postgres, api-gateway, db-worker, migrate, pg-backup, reconcile | The environment variable only sets the password the first time the data directory is created, so change it in two places. `docker compose exec postgres psql -U cex_user -d cex_db -c "ALTER USER cex_user PASSWORD '<new>'"`, update `.env.production`, then `docker compose up -d` (this recreates the services that carry the old value). Use hex characters only, so the URL needs no escaping. |
| `REDIS_PASSWORD` | redis and every service that uses Redis | A short maintenance window: `docker compose stop api-gateway ws-server market-data db-worker engine engine-backup`, change `.env.production`, `docker compose up -d redis`, start the rest. Redis keeps its data (AOF). |
| Admin account password | the seeded `admin@cex.local` | There is **no change-password endpoint**. Make a hash and set it directly: `docker compose run --rm --no-deps --entrypoint node reconcile -e "require('argon2').hash(process.argv[1],{type:2}).then(console.log)" '<new password>'` then `UPDATE "User" SET "passwordHash" = '<hash>' WHERE email = 'admin@cex.local';` and revoke that user's refresh tokens. |
| `GRAFANA_ADMIN_PASSWORD` | grafana | The variable only applies at first start. `docker compose exec grafana grafana cli admin reset-admin-password '<new>'`. |
| TLS certificate | nginx | Replace `fullchain.pem` and `privkey.pem`, then `docker compose exec nginx nginx -s reload`. With Let's Encrypt, a renewal job does this. |

If a secret may have leaked, rotate it and treat what it protected as exposed: a leaked `JWT_ACCESS_SECRET` lets someone sign
a token for any user, so also revoke refresh tokens and review the audit log.

## 8. Backups

| What | Where | How often | Kept | Checked |
| ---- | ----- | --------- | ---- | ------- |
| Engine data (snapshots and journal), with a SHA-256 manifest | volume `engine-backups` | every 15 min | 96 (a day) | re-read and compared with the manifest right after each backup |
| Postgres, logical dump (`pg_dump -Fc`) | volume `pg-backups` | daily | 14 | `pg_restore --list` right after |
| Postgres write-ahead log | volume `pgwal` | continuously | not pruned | not usable on its own, see below |

**Recovery point.** The engine can lose at most the backup interval (15 minutes) if its disk is lost; a crash that leaves the disk
intact loses nothing (the journal is written before every acknowledgement; with `ENGINE_FSYNC_MS=50`, an operating-system crash
can lose up to 50 ms of commands).

**Off the machine.** Backups on the same disk as the data are not backups. Set `BACKUP_UPLOAD_COMMAND` (it runs after each backup
with `BACKUP_PATH` set), for example `aws s3 sync "$BACKUP_PATH" s3://my-bucket/engine/$(basename "$BACKUP_PATH")/`. The images
contain no cloud client; build one in, mount one, or use a mounted network path. A failed upload makes the round count as failed
and the stale-backup alert fire.

**Point-in-time recovery of Postgres is not set up.** The WAL is archived, but replaying it needs a physical base backup
(`pg_basebackup`), which this stack does not take (the default `pg_hba` does not allow replication connections from another
container). Daily dumps are the supported restore. The engine is the source of truth and Postgres can be brought level with it
(section 6), so the dump only needs to be recent enough for the engine's retained journal to cover the difference.

Check a backup by hand, any time:

```bash
docker compose run --rm --no-deps -v cex_engine-backups:/backups engine apps/engine/dist/backup-cli.js list /backups/engine
docker compose run --rm --no-deps -v cex_engine-backups:/backups engine apps/engine/dist/backup-cli.js verify /backups/engine/<name>
```

## 9. Restoring

The engine is the source of truth for money; Postgres is derived from it; Redis holds only in-flight messages and caches. So a
restore rebuilds the engine first, then makes Postgres agree with it. **Order matters.**

**Rule that is easy to get wrong:** after the engine is restored to an earlier point, the Redis streams must be reset. Their events
carry sequence numbers from the timeline that was lost; the DB worker ignores an event whose number is not newer than what
Postgres holds, so replaying a new timeline on top of the old streams silently corrupts the projection.

### Scenario A: the engine process crashed, its disk is fine
Nothing to do. It restarts, loads the newest snapshot, replays the journal, checks the invariants and carries on. Commands that were
journaled but not yet acknowledged are recognised by id and answered with their original result. *(Exercised by the crash test in
`persistence.test.ts` and `backup.test.ts`, not on a real container.)*

### Scenario B: the engine's data volume is lost or corrupt, Postgres and Redis are fine
```bash
docker compose stop api-gateway ws-server market-data db-worker engine engine-backup reconcile
# 1. the newest verified backup, into the data volume (--force replaces what is there)
docker compose run --rm --no-deps -v cex_engine-backups:/backups engine apps/engine/dist/backup-cli.js list /backups/engine
docker compose run --rm --no-deps -v cex_engine-backups:/backups engine apps/engine/dist/backup-cli.js restore /backups/engine/<newest> /data/engine --force
# 2. reset the streams and the caches derived from them
docker compose exec redis redis-cli DEL engine.commands engine.replies engine.events engine.events.dead md:checkpoint depth:SOL_USDT depth:BTC_USDT ticker:SOL_USDT ticker:BTC_USDT
# 3. rebuild market data's order books from the restored engine
docker compose run --rm --entrypoint npx -e REDIS_URL="redis://:${REDIS_PASSWORD}@redis:6379" reconcile tsx scripts/seed-market-data.ts
# 4. bring Postgres level with the restored engine (it may hold events the engine lost; those rows are rewritten or left, see below)
docker compose run --rm --entrypoint npx reconcile tsx scripts/project-catch-up.ts
# 5. start, engine first (the gateway then re-sends the markets)
docker compose up -d engine && docker compose up -d api-gateway db-worker market-data ws-server engine-backup reconcile
# 6. check
docker compose run --rm --entrypoint npx reconcile tsx scripts/reconcile.ts
```
The restore command recovers and checks the invariants before it returns, so a backup whose state does not add up is refused.
Commands acknowledged after the backup are lost with the disk; users whose orders were in that window must be told.
**Postgres can be ahead of the restored engine** (it projected events the lost journal made). The catch-up tool does not delete
those rows; reconciliation will show them as drift, and that drift is real: it is money Postgres shows that the engine no longer has.
Resolve it by hand (or `dbw:rebuild` plus step 4) before reopening.

### Scenario C: Postgres is lost, the engine and Redis are fine
```bash
docker compose stop api-gateway db-worker reconcile pg-backup
docker compose exec -T postgres psql -U cex_user -d postgres -c 'DROP DATABASE IF EXISTS cex_db' -c 'CREATE DATABASE cex_db'
docker compose run --rm --no-deps --entrypoint sh -v cex_pg-backups:/backups pg-backup -c 'ls -1 /backups/pg | tail -3'
docker compose run --rm --no-deps --entrypoint sh -v cex_pg-backups:/backups pg-backup -c 'pg_restore --no-owner --dbname=cex_db /backups/pg/<newest>.dump'
docker compose run --rm migrate
docker compose run --rm --entrypoint npx reconcile tsx scripts/project-catch-up.ts      # fills everything the dump is missing
docker compose up -d api-gateway db-worker pg-backup reconcile
docker compose run --rm --entrypoint npx reconcile tsx scripts/reconcile.ts
```
The catch-up needs the engine's journal to reach back to a snapshot at or before the dump's position. If the dump is older than
that, the tool stops and says so. Restore an older engine backup into a *separate* directory and use that, or accept that the
gap's history is gone and rebuild the balances (section 6).

### Scenario D: everything is lost
Both of the above, in this order: new host and volumes; `.env.production` from the secrets manager; start Postgres and Redis only
(`docker compose up -d postgres redis`); migrate; restore **Postgres** (scenario C, first four commands); restore the **engine**
(scenario B, steps 1 to 3) choosing the backup whose oldest snapshot is at or before the dump's position, so the catch-up can
span the difference; catch-up; start everything; reconcile.

### The drill

Do this on a copy of the real stack, before it is needed and then every quarter. It passes only if the final reconciliation exits 0
and a few balances read in the UI match the figures taken before the disaster.

1. Under light load, note the engine sequence (`engine_seq`), the balances of three users, and the output of `reconcile`.
2. Take a backup now: let `engine-backup` and `pg-backup` run, or run them by hand. Verify both.
3. Keep trading for ten minutes (so the backups are behind the live state).
4. **Destroy:** `docker compose down -v` (this removes every volume).
5. Recreate from the backups: scenario D.
6. Record: time taken start to finish; the engine sequence reached; whether `reconcile` exited 0; whether the three balances
   match what they were at the backup point; what had to be done by hand.

| Date | Scenario | Result | Time to restore | Zero drift | Notes |
| ---- | -------- | ------ | --------------- | ---------- | ----- |
| 2026-11-29 | Engine data, in process (tests, not containers) | Engine backup, wipe and restore gives an identical state hash, equal balances, conservation holds; a restored projection completed from the journal reconciles to zero drift | seconds | yes (in memory) | Exercises the logic only: no Docker, Postgres or Redis. |
| – | A to D on a real stack | **not yet run** | – | – | – |

## 10. Known limitations

- **Nothing has run in containers.** Expect to fix small things the first time: image builds, Nginx syntax, health checks, volume
  permissions on the shell scripts.
- **Alerts go nowhere** until `alertmanager.yml` has a real receiver.
- **No change-password or forgot-password feature**, and no e-mail verification. Account recovery is a database operation.
- **`JWT_REFRESH_SECRET` is dead configuration** (kept only because the shared config schema requires it).
- **Deposits create money** (`/wallet/deposit` is a simulation, capped per request and per day by `DEV_DEPOSIT_MAX`). Not for real value.
- **No point-in-time recovery of Postgres** (section 8).
- **A restore can lose up to 15 minutes of commands**, and the engine's snapshots and journal are the only way to rebuild the
  projection, so they are only as old as the engine's retention.
- **The 24-hour statistics and open candles reset** after a restore until trades happen again; depth is re-seeded.
- **Nginx's Content-Security-Policy allows inline scripts and styles** because the web app writes them; tightening it needs a
  per-request nonce in the app.
- **One engine, one core.** There is no hot standby; recovery is a restart, and takes as long as the journal replay (the
  recovery-time benchmark for a million commands has not been completed).
