#!/bin/sh
# Runs the reconciliation (engine balances against Postgres, and each asset adds up) every RECONCILE_INTERVAL_SECONDS
# (default daily) and leaves the result where node-exporter reads it, for the ReconciliationFailing alert.
#
# NOT YET RUN in a container. The comparison itself is tested (apps/db-worker/src/reconcile.test.ts); the script that reads
# the engine data and Postgres has not been run against either.
#
# The engine's data is mounted read-only and read without changing anything, so this is safe beside the running engine.
# Five readings, five seconds apart: the projection can trail the engine by moments, and only a difference that is still
# there on every reading counts as drift.
set -u
INTERVAL="${RECONCILE_INTERVAL_SECONDS:-86400}"
cd /repo || exit 1
while true; do
  npx tsx scripts/reconcile.ts --metrics-file /textfile/reconcile.prom --attempts 5 --delay-ms 5000 \
    || echo "reconcile: exited non-zero (see the output above); reconcile_ok is 0 until a run passes" >&2
  sleep "$INTERVAL"
done
