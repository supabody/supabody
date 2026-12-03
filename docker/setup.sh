#!/usr/bin/env bash
# Sets up and starts a self-hosted Supabody, or updates one: the one command self-hosters need.
#
#   ./docker/setup.sh                 first run: asks a few questions, writes docker/.env, starts everything
#   git pull && ./docker/setup.sh     update: backs up the database (if backups are set up), rebuilds, restarts
#
# Needs Docker with the Compose plugin, nothing else. docker/.env holds your settings and secrets;
# once it exists it is never overwritten (changing AUTH_SECRET would sign everyone out and make
# stored provider tokens unreadable), so a re-run asks nothing.
#
# Without questions (scripts, CI):
#   ./docker/setup.sh --yes --access local  [--url http://192.168.1.20:3000] [--port 3000]
#   ./docker/setup.sh --yes --access domain --url https://supabody.example.com
#   ./docker/setup.sh --yes --access tunnel --url https://supabody.example.com --tunnel-token <token>
# Add --no-start to only write docker/.env. See docs/self-hosting.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
env_file="$here/.env"

say() { printf '%s\n' "$*"; }
fail() { printf 'setup: %s\n' "$*" >&2; exit 1; }

assume_yes=false
start=true
access=""
url=""
port=""
tunnel_token=""
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) assume_yes=true ;;
    --no-start) start=false ;;
    --access) access="${2:?--access needs local, domain or tunnel}"; shift ;;
    --url) url="${2:?--url needs an address}"; shift ;;
    --port) port="${2:?--port needs a number}"; shift ;;
    --tunnel-token) tunnel_token="${2:?--tunnel-token needs the token}"; shift ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail "unknown option $1 (see --help)" ;;
  esac
  shift
done
[ -t 0 ] || assume_yes=true

ask() { # ask <question> <default>: prints the answer
  local answer
  if $assume_yes; then printf '%s' "$2"; return; fi
  read -r -p "$1${2:+ [$2]}: " answer
  printf '%s' "${answer:-$2}"
}

random_base64() { if command -v openssl >/dev/null; then openssl rand -base64 "$1"; else head -c "$1" /dev/urandom | base64; fi | tr -d '\n'; }
# Hex only: the database password ends up inside DATABASE_URL.
random_hex() { if command -v openssl >/dev/null; then openssl rand -hex "$1"; else od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; fi; }

# --- Prerequisites ---------------------------------------------------------------------------
command -v docker >/dev/null || fail "Docker is not installed. Install it from https://docs.docker.com/engine/install/ and run this again."
docker info >/dev/null 2>&1 || fail "cannot talk to Docker. Start it, or add yourself to the docker group (sudo usermod -aG docker \$USER, then log in again)."
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is missing. Install docker-compose-plugin (https://docs.docker.com/compose/install/linux/)."

# --- Settings (first run only) ---------------------------------------------------------------
setting() { # setting <name>: its value in docker/.env, empty if unset
  sed -n "s/^$1=//p" "$env_file" | tail -n 1
}

if [ -f "$env_file" ]; then
  say "Using the settings in docker/.env."
  saved="$(setting SUPABODY_ACCESS)"
  [ -z "$access" ] || [ "$access" = "${saved:-local}" ] \
    || fail "docker/.env is set up for '${saved:-local}' access. To switch, change SUPABODY_ACCESS and the related settings there (docs/self-hosting.md)."
  access="${saved:-local}"
else
  if [ -z "$access" ]; then
    say "How will people reach Supabody?"
    say "  local   on this machine or your home network, over plain HTTP"
    say "  domain  at your own domain, with HTTPS (needs ports 80 and 443 open to the internet)"
    say "  tunnel  through a Cloudflare Tunnel, with HTTPS and no open ports"
    access="$(ask "Choose local, domain or tunnel" local)"
  fi
  case "$access" in
    local)
      port="${port:-3000}"
      url="${url:-$(ask "Address you will open Supabody at" "http://localhost:$port")}"
      ;;
    domain)
      [ -n "$url" ] || url="https://$(ask "Your domain name (its DNS must point at this machine)" "")"
      ;;
    tunnel)
      say "In Cloudflare Zero Trust, create a tunnel (Networks > Tunnels), add a public hostname for it"
      say "and set that hostname's service to http://app:3000."
      [ -n "$url" ] || url="https://$(ask "The tunnel's public host name, e.g. supabody.example.com" "")"
      [ -n "$tunnel_token" ] || tunnel_token="$(ask "The tunnel token (the long value after --token in its install command)" "")"
      [ -n "$tunnel_token" ] || fail "a tunnel needs its token (--tunnel-token)."
      ;;
    *) fail "access must be local, domain or tunnel, not '$access'." ;;
  esac
  url="${url%/}"
  case "$url" in
    http://?*|https://?*) ;;
    *) fail "'$url' is not an address like https://supabody.example.com." ;;
  esac
  case "$url" in https://) fail "a host name is needed." ;; esac
  [ "$access" = local ] || case "$url" in https://*) ;; *) fail "$access access needs an https:// address." ;; esac

  (
    umask 077
    {
      say "# Written by docker/setup.sh on $(date -u +%Y-%m-%d). Settings: docs/self-hosting.md."
      say "# Keep a copy of AUTH_SECRET somewhere safe: without it, a restored backup cannot be used."
      say "SUPABODY_ACCESS=$access"
      say "PUBLIC_URL=$url"
      say "AUTH_SECRET=$(random_base64 32)"
      say "POSTGRES_PASSWORD=$(random_hex 24)"
      case "$access" in
        local) say "SUPABODY_PORT=$port" ;;
        tunnel) say "TUNNEL_TOKEN=$tunnel_token" ;;
      esac
      say ""
      say "# Optional: email for sign-in links. Without it, the links appear in the app's log."
      say "SMTP_URL="
      say "MAIL_FROM="
      say "# Optional: a free USDA FoodData Central key adds generic foods to food search."
      say "USDA_API_KEY="
    } > "$env_file"
  )
  say "Wrote docker/.env."

  if [ ! -f "$here/backup.env" ] && ! $assume_yes \
    && [ "$(ask "Set up encrypted database backups (recommended)? y/n" y)" = y ]; then
    (
      umask 077
      random_base64 32 > "$here/backup.pass"
      printf 'BACKUP_PASSPHRASE_FILE=%s\n' "$here/backup.pass" > "$here/backup.env"
    )
    say "Wrote the backup passphrase to docker/backup.pass. Keep a copy of it somewhere else:"
    say "without it, no backup can be read."
  fi
fi

# The commit being built, for the source link every page shows (AGPL-3.0, section 13).
GIT_COMMIT="$(git -C "$here/.." rev-parse HEAD 2>/dev/null || true)"
export GIT_COMMIT
compose=(docker compose -f "$here/compose.yml")
case "$access" in
  domain) compose+=(-f "$here/compose.proxy.yml") ;;
  tunnel) compose+=(-f "$here/compose.tunnel.yml") ;;
esac

$start || { say "Settings are ready; start with: ${compose[*]} up -d --build --wait"; exit 0; }

# --- Back up before an update ----------------------------------------------------------------
if [ -f "$here/backup.env" ] && [ -n "$("${compose[@]}" ps --quiet db 2>/dev/null)" ]; then
  say "Backing up the database before updating..."
  "$here/backup.sh" || fail "the backup failed, so nothing was changed. Fix it, or move docker/backup.env away to update without a backup."
fi

# --- Start -----------------------------------------------------------------------------------
say "Building and starting Supabody (the first build takes a few minutes)..."
"${compose[@]}" up -d --build --wait --remove-orphans

url="$(setting PUBLIC_URL)"
say ""
say "Supabody is running at $url"
if [ -z "$(setting SMTP_URL)" ]; then
  say "No email is set up, so sign-in links appear in the log:"
  say "  ${compose[*]} logs app | grep -A4 '\\[mail\\]'"
fi
[ -f "$here/backup.env" ] && say "Back up every night with a cron line such as: 30 2 * * * $here/backup.sh"
say "Update later with: git pull && ./docker/setup.sh"
