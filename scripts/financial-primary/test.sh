#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture=$(mktemp -d)
trap 'pg_ctl -D "$fixture/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$fixture"' EXIT
export FIXTURE_PASSWORD="$(openssl rand -hex 32)"
printf '%s\n' "$FIXTURE_PASSWORD" > "$fixture/pw"
initdb -D "$fixture/db" -A scram-sha-256 --pwfile="$fixture/pw" -U sandbox80 --locale=C -E UTF8 >/dev/null
pg_ctl -D "$fixture/db" -o "-k '' -h 127.0.0.1 -p 55480" -l "$fixture/server.log" start || { cat "$fixture/server.log"; exit 1; }
node scripts/financial-primary/test.mjs
