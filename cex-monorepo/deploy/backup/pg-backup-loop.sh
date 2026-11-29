#!/bin/sh
# A logical dump of the database every BACKUP_INTERVAL_SECONDS (default daily), kept for BACKUP_KEEP rounds.
#
# NOT YET RUN: needs a live Postgres. Connection settings come from PGHOST, PGUSER, PGPASSWORD and PGDATABASE.
#
# What this gives you: a restore to the moment of any retained dump (pg_restore). What it does not: restore to a moment
# between dumps. WAL files are archived (see docker-compose.yml), but replaying them needs a physical base backup
# (pg_basebackup), which this stack does not take. See documentation/runbook.md, "Database".
#
# A dump is written under a temporary name, checked by listing its contents, and only then renamed into place.
set -u

INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
KEEP="${BACKUP_KEEP:-14}"
DEST=/backups/pg
METRICS=/textfile/backup-postgres.prom

record() { # $1 = 1 for success, 0 for failure
  [ -d /textfile ] || return 0
  now=$(date +%s)
  last="$now"
  if [ "$1" = 0 ]; then
    last=0
    [ -f "$METRICS" ] && last=$(sed -n 's/^backup_last_success_timestamp_seconds{kind="postgres"} //p' "$METRICS")
    [ -n "$last" ] || last=0
  fi
  {
    echo '# HELP backup_last_success_timestamp_seconds When the last backup finished, was verified and was uploaded.'
    echo '# TYPE backup_last_success_timestamp_seconds gauge'
    echo "backup_last_success_timestamp_seconds{kind=\"postgres\"} $last"
    echo '# HELP backup_last_attempt_ok 1 if the most recent attempt succeeded.'
    echo '# TYPE backup_last_attempt_ok gauge'
    echo "backup_last_attempt_ok{kind=\"postgres\"} $1"
  } > "$METRICS.tmp" && mv "$METRICS.tmp" "$METRICS"
}

prune() {
  # Newest KEEP dumps stay. (awk rather than head -n -N, which not every head supports.)
  ls -1 "$DEST"/cex-*.dump 2>/dev/null | sort | awk -v keep="$KEEP" '{ line[NR] = $0 } END { for (i = 1; i <= NR - keep; i++) print line[i] }' | while read -r old; do rm -f "$old"; done
}

mkdir -p "$DEST"
while true; do
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  out="$DEST/cex-$stamp.dump"
  if pg_dump --format=custom --no-owner --file="$out.partial" \
     && pg_restore --list "$out.partial" > /dev/null \
     && mv "$out.partial" "$out"; then
    prune
    if [ -n "${BACKUP_UPLOAD_COMMAND:-}" ]; then
      if BACKUP_PATH="$out" sh -c "$BACKUP_UPLOAD_COMMAND"; then record 1; else echo "pg-backup: upload failed" >&2; record 0; fi
    else
      record 1
    fi
  else
    echo "pg-backup: dump failed" >&2
    rm -f "$out.partial"
    record 0
  fi
  sleep "$INTERVAL"
done
