# Self-hosting Supabody

Supabody runs as one container plus a Postgres database.

## Quick start

You need a machine with [Docker](https://docs.docker.com/engine/install/) and git. Then:

```
git clone <repository URL> supabody
cd supabody
./docker/setup.sh
```

The script asks how people will reach Supabody, then does the rest. It creates random secrets in
`docker/.env`, offers to set up encrypted backups, builds the image and starts the app and its
database. When it finishes, it prints the address. Open it and sign in with your email address.

| Choice | Use it for | What you need |
|---|---|---|
| `local` | Trying it out, or using it at home | Nothing more. Supabody answers at `http://<this machine>:3000` |
| `domain` | Your own domain with HTTPS, with Caddy getting the certificate | A domain name whose DNS points at this machine; ports 80 and 443 open |
| `tunnel` | HTTPS through a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), with no open ports and no public IP address | A free Cloudflare account and a domain on Cloudflare |

Cloud AI assistants (Claude, ChatGPT, Gemini) only connect to an HTTPS address they can reach, so
`local` only suits assistants that run on the same computer or network.

For a tunnel, first create one in Cloudflare Zero Trust (**Networks > Tunnels**). Give it a public
host name, for example `supabody.example.com`, with service type `HTTP` and URL `app:3000`. The
script then asks for that host name and the tunnel's token (the long value after `--token` in its
install command).

To set up without questions, for example from another script:

```
./docker/setup.sh --yes --access local
./docker/setup.sh --yes --access domain --url https://supabody.example.com
./docker/setup.sh --yes --access tunnel --url https://supabody.example.com --tunnel-token <token>
```

**Keep a copy of `docker/.env`, and of `docker/backup.pass` if you set up backups, somewhere other
than this machine.** `AUTH_SECRET` in `.env` encrypts the keys of connected services, and the
passphrase is needed to open a backup.

## Setting up by hand

`setup.sh` only writes `docker/.env` and runs Compose. To do the same yourself:

1. In the `docker` folder, create `.env` with at least these three settings:
   ```
   PUBLIC_URL=https://supabody.example.com
   AUTH_SECRET=<output of: openssl rand -base64 32>
   POSTGRES_PASSWORD=<output of: openssl rand -hex 24>
   ```
2. Start it:
   ```
   docker compose up -d --build
   ```
   For HTTPS with Caddy, use `docker compose -f compose.yml -f compose.proxy.yml up -d --build`.
   For a Cloudflare Tunnel, set `TUNNEL_TOKEN` and use `-f compose.yml -f compose.tunnel.yml` in
   the same way.

## Signing in without an email server

Until SMTP is configured, sign-in links are not emailed. They are written to the log instead:

```
docker compose logs app | grep -A4 "\[mail\]"
```

Open the link from the log to sign in.

## Settings

All settings are environment variables in `docker/.env`, which `setup.sh` writes on its first run
and never overwrites after that. To change a setting, edit the file and run `./docker/setup.sh`
again.

To switch to another way of reaching Supabody later, edit these settings yourself:

- Set `SUPABODY_ACCESS` to `local`, `domain` or `tunnel`.
- Set `PUBLIC_URL` to the new address.
- For a tunnel, add `TUNNEL_TOKEN`.

Then run `./docker/setup.sh` again.

| Variable | Required | Meaning |
|---|---|---|
| `PUBLIC_URL` | yes | Address users open Supabody at, without a trailing slash. |
| `AUTH_SECRET` | yes | At least 32 random characters. Changing it signs everyone out. |
| `POSTGRES_PASSWORD` | yes | Password of the bundled database. |
| `SUPABODY_PORT` | no | Host port to publish (default `3000`). Not used with `domain` or `tunnel`, where nothing reaches the app directly. |
| `SUPABODY_ACCESS` | no | Only used by `setup.sh`: `local` (default), `domain` (adds `compose.proxy.yml`) or `tunnel` (adds `compose.tunnel.yml`). |
| `TUNNEL_TOKEN` | with `tunnel` | Token of your Cloudflare Tunnel. |
| `TRUST_PROXY` | no | Set to `true` when a reverse proxy sits in front, so rate limits apply per visitor: Supabody then takes the visitor's address from the last entry of `X-Forwarded-For`, which the proxy must set. Without it, behind a proxy, every request counts as coming from the proxy, so all visitors share the sign-in limits and all Apple Health Shortcut users share one rate limit (see [providers/apple-health.md](providers/apple-health.md#for-people-running-a-server)). `compose.proxy.yml` sets it. Leave `false` if the container is reachable directly. |
| `CLIENT_IP_HEADER` | no | A header in which the proxy names the visitor, read before `X-Forwarded-For` when `TRUST_PROXY` is `true`. `compose.tunnel.yml` sets it to `cf-connecting-ip`, because behind a Cloudflare Tunnel the visitor's address is there. Set it only when every request comes through that proxy, otherwise visitors can choose their own address. |
| `SOURCE_URL` | no | Where the source code of the version you run is published; every page links to it. Defaults to the Supabody repository. **If you change the code and let others use your server, the AGPL-3.0 requires you to publish your changed source and point this at it.** |
| `PRIVACY_URL`, `TERMS_URL` | no | Your privacy policy and terms of service. The sign-in page links to them and says that continuing accepts the terms; without them it only states the minimum age (16). If you let other people use your server, you are responsible for both documents. |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT` | no | A Sentry project for server error reports. Off when unset. A report holds only the error type, its message with email addresses, ids, tokens and numbers replaced, the stack and the route or job name: never the request, the user or data from the database (`apps/server/src/errors.ts`). Set your Sentry project's data retention as your privacy policy says. |
| `RAW_PAYLOAD_RETENTION_DAYS` | no | Days to keep the stored copies of provider responses and webhook bodies (default `90`, `0` keeps them for good). See [Stored provider responses](#stored-provider-responses). |
| `SMTP_URL` | no | Mail server for sign-in links, e.g. `smtps://user:password@smtp.example.com:465`. |
| `MAIL_FROM` | no | Sender, e.g. `Supabody <no-reply@example.com>`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | no | Enables "Continue with Google". Redirect address: `<PUBLIC_URL>/api/auth/callback/google`. |
| `APPLE_CLIENT_ID`, `APPLE_CLIENT_SECRET` | no | Enables "Continue with Apple". Redirect address: `<PUBLIC_URL>/api/auth/callback/apple`. |
| `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET`, `GARMIN_WEBHOOK_SECRET` | no | Only if you have your own Garmin Connect Developer Program app. See [providers/garmin.md](providers/garmin.md). |
| `GARMIN_PERSONAL_KEYS` | no | Whether users may paste a Garmin Personal API key. Default: yes without a Garmin app, no with one. Set `true` to offer both. |
| `GARMIN_BACKFILL_DAYS`, `GARMIN_BACKFILL_REQUESTS_PER_MINUTE` | no | Only with your own Garmin app: days of history requested when a user connects (default 90, 0 = none) and the most history requests sent per minute (default 60). |
| `INTERVALS_CLIENT_ID`, `INTERVALS_CLIENT_SECRET`, `INTERVALS_WEBHOOK_SECRET` | no | Only if you have your own Intervals.icu OAuth app. See [providers/intervals-icu.md](providers/intervals-icu.md). |
| `USDA_API_KEY` | no | A free USDA FoodData Central key ([sign up](https://fdc.nal.usda.gov/api-key-signup)) adds generic foods to the assistant's food search. Without it, food search uses Open Food Facts only. Food lookups send the search text or barcode to those services, never anything about the user. |

## Getting data in

No extra settings are needed. After signing in, open **Data sources** and:

- paste your **Garmin Personal API key** ([how](providers/garmin.md)),
- paste your **Intervals.icu API key** ([how](providers/intervals-icu.md)), or
- upload FIT, GPX or TCX files, or a zip of them (for example a Garmin data export).

Keys are stored encrypted with a key derived from `AUTH_SECRET`. If you change
`AUTH_SECRET`, connected services have to be connected again.

## Stored provider responses

Supabody keeps a copy of everything a connected service sends (API responses and webhook
bodies) before reading it, so a reading mistake can be traced. These copies are deleted by an
hourly clean-up once they are older than `RAW_PAYLOAD_RETENTION_DAYS` (default 90). The workouts,
sleep and other records made from them are not affected. Set it to `0` to keep the copies for good;
expect the database to grow steadily if you do.

Files you upload yourself are never deleted by the clean-up. They are your originals, and the
upload list and the "already imported" check rely on them. They are removed when the account is
deleted.

## Connecting your AI assistant

Open **Assistant** in Supabody. It shows a one-click link or a one-line command for Claude,
ChatGPT and Gemini, with your server's address filled in. Your server also hands out the assistant
plugins (connection plus coaching skills) under `<PUBLIC_URL>/plugins/`; see
[assistants.md](assistants.md). Cloud assistants need the server to be
reachable over HTTPS from the assistant provider's servers; `localhost` works only with
assistants that run on your own computer.

The same page lists the assistants you have connected. **Disconnect** ends one assistant's
access at once; it has to sign in again to come back.

## Updating

```
git pull
./docker/setup.sh
```

With `docker/.env` already in place, the script asks nothing. If backups are set up, it backs up
the database first, then rebuilds and restarts.

Database changes are applied automatically when the app starts.

## Backups

All data is in the `db` volume. `docker/backup.sh` takes an encrypted dump, checks it can be read
back, keeps two weeks of dumps in `docker/backups` and can copy each one off the machine: to another
machine with `rsync` (`BACKUP_REMOTE` in `docker/backup.env`; old copies there stay until you remove
them), or to an S3-compatible bucket such as Cloudflare R2 (`BACKUP_S3_URL`, see below), where copies
older than two weeks are removed. `docker/restore.sh <dump>` puts one back.

If you said yes to backups in `setup.sh`, the passphrase is in `docker/backup.pass` and backups
run before every update. To back up every night as well, add a cron line (`crontab -e`):

```
30 2 * * * /path/to/supabody/docker/backup.sh
```

To set backups up by hand instead:

```
openssl rand -base64 32 > docker/backup.pass && chmod 600 docker/backup.pass
echo "BACKUP_PASSPHRASE_FILE=$PWD/docker/backup.pass" > docker/backup.env
docker/backup.sh
```

Keep a copy of the passphrase somewhere else.

To copy each dump to a bucket, add to `docker/backup.env` (Cloudflare R2 shown; for a bucket that
must stay in the EU, create it with the EU jurisdiction and use the `.eu.` endpoint):

```
BACKUP_S3_URL=s3://<bucket>/db/
BACKUP_S3_ENDPOINT=https://<account id>.eu.r2.cloudflarestorage.com
AWS_ACCESS_KEY_ID=<key id>
AWS_SECRET_ACCESS_KEY=<secret>
```

Use a key that can only read, write and delete in that bucket. The upload runs in the
`amazon/aws-cli` container, so nothing more needs installing. `BACKUP_S3_KEEP_DAYS` changes how long
copies are kept there (default: as long as local ones). If the upload fails, the script fails, and an
update waiting on it stops.

## Health check

`GET /healthz` returns `{"status":"ok"}` when the app can reach its database.
