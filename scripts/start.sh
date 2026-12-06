#!/bin/sh
# Container entrypoint: sync the schema, then start the app.
#
# Why this exists: Prisma's `db push` hangs when it goes through Supabase's
# transaction pooler (port 6543 / pgbouncer). When that happens the server
# never starts and Render reports "No open ports detected". So:
#   1. schema push always uses a session-mode connection (port 5432 on the same
#      Supabase pooler host, which also works over IPv4 on Render free);
#      it is derived from DATABASE_URL if DIRECT_URL is missing or on 6543;
#   2. the push has a timeout and never blocks the app from starting.

to_session_url() {
  echo "$1" | sed -E 's#:6543/#:5432/#; s#([?&])(pgbouncer|connection_limit)=[^&]*&?#\1#g; s#[?&]$##'
}

if [ -z "$DIRECT_URL" ] || echo "$DIRECT_URL" | grep -q ':6543/'; then
  export DIRECT_URL="$(to_session_url "${DIRECT_URL:-$DATABASE_URL}")"
fi

echo "[start] syncing database schema (session connection)..."
if timeout 120 npx prisma db push --accept-data-loss --skip-generate; then
  echo "[start] schema sync done"
else
  echo "[start] WARNING: schema sync failed or timed out - starting the app anyway"
fi

exec node dist/all-in-one.js
