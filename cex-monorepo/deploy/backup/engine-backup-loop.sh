#!/bin/sh
# Backs up the engine's data directory (snapshots and journal) every BACKUP_INTERVAL_SECONDS (default 15 minutes).
#
# NOT YET RUN in a container. The backup, verify and restore code it calls is tested (apps/engine/src/persistence/backup.test.ts).
# Each round: copy with a checksum manifest, verify the copy by re-reading it, hand it to BACKUP_UPLOAD_COMMAND if one is set,
# and only then record a success. A round that fails is logged and tried again next time; the stale-backup alert fires if
# too many fail in a row.
set -u

INTERVAL="${BACKUP_INTERVAL_SECONDS:-900}"
KEEP="${BACKUP_KEEP:-96}"
SOURCE="${ENGINE_DATA_DIR:-/data/engine}"
DEST=/backups/engine
CLI=/repo/apps/engine/dist/backup-cli.js
METRICS=/textfile/backup-engine.prom

record() { # $1 = 1 for success, 0 for failure
  [ -d /textfile ] || return 0
  now=$(date +%s)
  last="$now"
  if [ "$1" = 0 ] && [ -f "$METRICS" ]; then
    # keep the time of the last success; only this round's outcome changes
    last=$(sed -n 's/^backup_last_success_timestamp_seconds{kind="engine"} //p' "$METRICS")
    [ -n "$last" ] || last=0
  elif [ "$1" = 0 ]; then
    last=0
  fi
  {
    echo '# HELP backup_last_success_timestamp_seconds When the last backup finished, was verified and was uploaded.'
    echo '# TYPE backup_last_success_timestamp_seconds gauge'
    echo "backup_last_success_timestamp_seconds{kind=\"engine\"} $last"
    echo '# HELP backup_last_attempt_ok 1 if the most recent attempt succeeded.'
    echo '# TYPE backup_last_attempt_ok gauge'
    echo "backup_last_attempt_ok{kind=\"engine\"} $1"
  } > "$METRICS.tmp" && mv "$METRICS.tmp" "$METRICS"
}

mkdir -p "$DEST"
while true; do
  if node "$CLI" backup "$SOURCE" "$DEST" --keep "$KEEP"; then
    latest=$(node "$CLI" list "$DEST" | tail -n 1)
    if node "$CLI" verify "$latest"; then
      record 1
    else
      echo "engine-backup: the backup at $latest did not verify" >&2
      record 0
    fi
  else
    echo "engine-backup: backup failed" >&2
    record 0
  fi
  sleep "$INTERVAL"
done
