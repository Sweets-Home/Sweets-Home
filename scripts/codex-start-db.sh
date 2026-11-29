#!/usr/bin/env bash
# Starts the local PostgreSQL 16 cluster if it is not running (Codex cloud, or any Ubuntu machine without Docker).
# Safe to run repeatedly. On a laptop with Docker, use `npm run db:up` instead.
set -euo pipefail
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

if ! $SUDO pg_lsclusters 2>/dev/null | grep -q '^16 *main'; then
  $SUDO pg_createcluster 16 main
fi
if ! $SUDO pg_lsclusters | grep -q '^16 *main.*online'; then
  $SUDO pg_ctlcluster 16 main start
fi
# Allow password logins on localhost (the sandbox role uses a password).
HBA=/etc/postgresql/16/main/pg_hba.conf
if ! grep -q 'sah-sandbox' "$HBA"; then
  echo 'host all all 127.0.0.1/32 scram-sha-256 # sah-sandbox' | $SUDO tee -a "$HBA" >/dev/null
  $SUDO pg_ctlcluster 16 main reload
fi
$SUDO pg_lsclusters
echo "export DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@localhost:5432/postgres"
echo "export DATABASE_URL=postgres://sah:sah_local_only@localhost:5432/sah_dev"
