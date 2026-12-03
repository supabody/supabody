#!/usr/bin/env bash
# Takes an encrypted dump of the Supabody database and optionally copies it off the machine.
# Run it from a timer (see docs/self-hosting.md, Backups). Settings come from the environment or from
# docker/backup.env next to this file:
#
#   BACKUP_PASSPHRASE_FILE  file holding the encryption passphrase (required; keep a copy elsewhere)
#   BACKUP_DIR              where dumps are kept locally            (default: ./backups)
#   BACKUP_KEEP_DAYS        local dumps older than this are removed (default: 14)
#   BACKUP_REMOTE           rsync target for the off-site copy, e.g. user@host:supabody/ (optional)
#   BACKUP_REMOTE_KEEP_DAYS remote dumps older than this are removed; needs BACKUP_REMOTE (default: 90)
#   COMPOSE_PROJECT         compose project name                    (default: supabody)
#   DB_CONTAINER            name of a Postgres container to dump instead of the compose project's
#                           db service, for a database not run by this compose project (optional)
#   BACKUP_ENV              settings file to read                   (default: backup.env next to this file)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
env_file="${BACKUP_ENV:-$here/backup.env}"
# shellcheck disable=SC1090
[ -f "$env_file" ] && . "$env_file"

: "${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE to a file holding the passphrase}"
[ -s "$BACKUP_PASSPHRASE_FILE" ] || { echo "backup: $BACKUP_PASSPHRASE_FILE is missing or empty" >&2; exit 1; }
dir="${BACKUP_DIR:-$here/backups}"
keep="${BACKUP_KEEP_DAYS:-14}"
if [ -n "${DB_CONTAINER:-}" ]; then
  db=(docker exec -i "$DB_CONTAINER")
else
  db=(docker compose -p "${COMPOSE_PROJECT:-supabody}" -f "$here/compose.yml" exec -T db)
fi

mkdir -p "$dir"
chmod 700 "$dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$dir/supabody-$stamp.dump.gpg"
partial="$file.partial"
trap 'rm -f "$partial"' EXIT

# The custom format is compressed already and restores with pg_restore.
"${db[@]}" pg_dump -U supabody -d supabody --format=custom --no-owner \
  | gpg --batch --yes --quiet --symmetric --cipher-algo AES256 --passphrase-file "$BACKUP_PASSPHRASE_FILE" --output "$partial"

# A dump that cannot be read back is not a backup: decrypt it and list its contents.
tables="$(gpg --batch --quiet --decrypt --passphrase-file "$BACKUP_PASSPHRASE_FILE" "$partial" \
  | "${db[@]}" pg_restore --list | grep -c ' TABLE DATA ' || true)"
[ "$tables" -gt 0 ] || { echo "backup: the new dump holds no tables; keeping older backups untouched" >&2; exit 1; }
mv "$partial" "$file"
chmod 600 "$file"
echo "backup: wrote $file ($(du -h "$file" | cut -f1), $tables tables)"

find "$dir" -name 'supabody-*.dump.gpg' -mtime "+$keep" -delete

if [ -n "${BACKUP_REMOTE:-}" ]; then
  rsync --archive --partial "$file" "$BACKUP_REMOTE"
  echo "backup: copied to $BACKUP_REMOTE"
fi
