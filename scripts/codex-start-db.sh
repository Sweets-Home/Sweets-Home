#!/usr/bin/env bash
# Starts the local PostgreSQL 16 cluster if it is not running (Codex cloud, or any Ubuntu machine without Docker).
# Safe to run repeatedly. On a laptop with Docker, use `npm run db:up` instead.
set -euo pipefail
sandbox_root_cmd=()
if [ "$(id -u)" -ne 0 ]; then
  if ! command -v sudo >/dev/null 2>&1 || ! sudo -n true; then
    echo "codex-start-db: starting the local cluster requires root or passwordless sudo" >&2
    exit 1
  fi
  sandbox_root_cmd=(sudo -n --)
fi

# A failed inspection is an error, not evidence that a cluster is absent.
sandbox_clusters=$("${sandbox_root_cmd[@]}" pg_lsclusters)
if ! grep -Eq '^16[[:space:]]+main[[:space:]]' <<< "$sandbox_clusters"; then
  "${sandbox_root_cmd[@]}" pg_createcluster 16 main
  sandbox_clusters=$("${sandbox_root_cmd[@]}" pg_lsclusters)
fi
if ! grep -Eq '^16[[:space:]]+main[[:space:]]+5432[[:space:]]' <<< "$sandbox_clusters"; then
  echo "codex-start-db: PostgreSQL 16/main must use the sandbox port 5432; refusing to target another cluster" >&2
  exit 1
fi
if ! grep -Eq '^16[[:space:]]+main[[:space:]]+5432[[:space:]]+online([[:space:]]|$)' <<< "$sandbox_clusters"; then
  "${sandbox_root_cmd[@]}" pg_ctlcluster 16 main start
fi
# Allow password logins on localhost (the sandbox role uses a password).
HBA=/etc/postgresql/16/main/pg_hba.conf
if ! sandbox_hba_contents=$("${sandbox_root_cmd[@]}" cat "$HBA"); then
  echo "codex-start-db: HBA inspection failed; authentication rules were not changed" >&2
  exit 1
fi
sandbox_hba_marker_status=0
grep -q 'sah-sandbox' <<< "$sandbox_hba_contents" || sandbox_hba_marker_status=$?
case "$sandbox_hba_marker_status" in
  0) ;;
  1)
    echo 'host all all 127.0.0.1/32 scram-sha-256 # sah-sandbox' | "${sandbox_root_cmd[@]}" tee -a "$HBA" >/dev/null
    "${sandbox_root_cmd[@]}" pg_ctlcluster 16 main reload
    ;;
  *)
    echo "codex-start-db: HBA marker inspection failed; authentication rules were not changed" >&2
    exit 1
    ;;
esac
"${sandbox_root_cmd[@]}" pg_lsclusters
echo "export DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@localhost:5432/postgres"
echo "export DATABASE_URL=postgres://sah:sah_local_only@localhost:5432/sah_dev"
