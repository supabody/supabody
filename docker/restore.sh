#!/usr/bin/env bash
# Restores a dump made by backup.sh into the running Dynadash database, REPLACING what is there.
#   docker/restore.sh backups/dynadash-20270101T030000Z.dump.gpg
# Uses the same settings as backup.sh (BACKUP_PASSPHRASE_FILE, COMPOSE_PROJECT, DB_CONTAINER, BACKUP_ENV).
# With DB_CONTAINER (a database not run by this compose project) the app is not stopped for you:
# stop it first and start it again afterwards with whatever runs it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
env_file="${BACKUP_ENV:-$here/backup.env}"
# shellcheck disable=SC1090
[ -f "$env_file" ] && . "$env_file"
file="${1:?usage: restore.sh <dump file>}"
: "${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE to a file holding the passphrase}"
if [ -n "${DB_CONTAINER:-}" ]; then
  target="$DB_CONTAINER"
  db=(docker exec -i "$DB_CONTAINER")
else
  target="${COMPOSE_PROJECT:-dynadash}"
  compose=(docker compose -p "$target" -f "$here/compose.yml")
  db=("${compose[@]}" exec -T db)
fi

if [ "${RESTORE_CONFIRM:-}" != "yes" ]; then
  read -r -p "This replaces ALL data in the '$target' database with $file. Type 'restore' to continue: " answer
  [ "$answer" = "restore" ] || { echo "restore: cancelled"; exit 1; }
fi

if [ -z "${DB_CONTAINER:-}" ]; then "${compose[@]}" stop app; fi
# Rebuild the database from nothing so no table from before the restore survives.
"${db[@]}" psql -U dynadash -d postgres -v ON_ERROR_STOP=1 \
  -c "drop database if exists dynadash with (force)" -c "create database dynadash owner dynadash"
gpg --batch --quiet --decrypt --passphrase-file "$BACKUP_PASSPHRASE_FILE" "$file" \
  | "${db[@]}" pg_restore -U dynadash -d dynadash --no-owner --exit-on-error
if [ -z "${DB_CONTAINER:-}" ]; then
  "${compose[@]}" start app
  echo "restore: done. The app applies any newer database changes as it starts."
else
  echo "restore: done. Start the app again; it applies any newer database changes as it starts."
fi
