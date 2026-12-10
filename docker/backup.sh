#!/usr/bin/env bash
# Takes an encrypted dump of the Supabody database and optionally copies it off the machine.
# Run it from a timer (see docs/self-hosting.md, Backups). Settings come from the environment or from
# docker/backup.env next to this file:
#
#   BACKUP_PASSPHRASE_FILE  file holding the encryption passphrase (required; keep a copy elsewhere)
#   BACKUP_DIR              where dumps are kept locally            (default: ./backups)
#   BACKUP_KEEP_DAYS        local dumps older than this are removed (default: 14)
#   BACKUP_REMOTE           rsync target for the off-site copy, e.g. user@host:supabody/ (optional;
#                           old copies there are not removed by this script)
#   BACKUP_S3_URL           S3-compatible bucket for the off-site copy, e.g. s3://supabody-backups/db/
#                           (optional; Cloudflare R2, Hetzner Object Storage, AWS S3...). Uploads run in the
#                           amazon/aws-cli container, so only Docker is needed.
#   BACKUP_S3_ENDPOINT      the storage's endpoint, e.g. https://<account id>.eu.r2.cloudflarestorage.com
#                           (leave unset for AWS S3)
#   BACKUP_S3_REGION        region name (default: auto, as R2 expects)
#   BACKUP_S3_KEEP_DAYS     copies in the bucket older than this are removed (default: BACKUP_KEEP_DAYS)
#   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
#                           a key that may read, write and delete in that bucket, and nothing else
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

if [ -n "${BACKUP_S3_URL:-}" ]; then
  : "${AWS_ACCESS_KEY_ID:?set AWS_ACCESS_KEY_ID for BACKUP_S3_URL}" "${AWS_SECRET_ACCESS_KEY:?set AWS_SECRET_ACCESS_KEY for BACKUP_S3_URL}"
  s3_url="${BACKUP_S3_URL%/}/"
  s3_keep="${BACKUP_S3_KEEP_DAYS:-$keep}"
  aws() {
    docker run --rm --network host -v "$dir:/backups:ro" \
      -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION="${BACKUP_S3_REGION:-auto}" \
      -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required -e AWS_RESPONSE_CHECKSUM_VALIDATION=when_required \
      "${BACKUP_S3_IMAGE:-amazon/aws-cli:2.27.0}" ${BACKUP_S3_ENDPOINT:+--endpoint-url "$BACKUP_S3_ENDPOINT"} "$@"
  }
  aws s3 cp --only-show-errors "/backups/$(basename "$file")" "$s3_url"
  echo "backup: copied to $s3_url"
  # The time is in the name, so copies are removed by it, not by when they were uploaded.
  cutoff="$(date -u -d "-$s3_keep days" +%Y%m%dT%H%M%SZ)"
  aws s3 ls "$s3_url" | awk '{print $4}' | grep -E '^supabody-[0-9]{8}T[0-9]{6}Z\.dump\.gpg$' | while read -r old; do
    stamp_of_old="${old#supabody-}"
    if [[ "${stamp_of_old%.dump.gpg}" < "$cutoff" ]]; then
      aws s3 rm --only-show-errors "$s3_url$old"
      echo "backup: removed $s3_url$old"
    fi
  done
fi
