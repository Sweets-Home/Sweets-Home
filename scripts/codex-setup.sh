#!/usr/bin/env bash
# Codex cloud environment setup for the Online Cook Portal. Codex runs it once per task container, with internet access,
# before the agent starts. It installs PostgreSQL 16 with PostGIS (the plans' database), creates the sandbox role and
# databases, and installs npm dependencies if the workspace exists yet. Synthetic sandbox credentials only: never put a
# Stripe key or any other secret here.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

# Check privilege capability before nvm, packages or cluster state can change.
# Arrays keep the root command empty without accidentally executing '-u'.
sandbox_root_cmd=()
if [ "$(id -u)" -eq 0 ]; then
  if ! command -v runuser >/dev/null 2>&1; then
    echo "codex-setup: root setup requires runuser to execute PostgreSQL commands as postgres" >&2
    exit 1
  fi
  sandbox_postgres_cmd=(runuser -u postgres --)
else
  if ! command -v sudo >/dev/null 2>&1 || ! sudo -n true; then
    echo "codex-setup: setup requires root or passwordless sudo; use a prepared PostgreSQL 16 environment" >&2
    exit 1
  fi
  sandbox_root_cmd=(sudo -n --)
  sandbox_postgres_cmd=(sudo -n -u postgres --)
fi

# Node.js 24 is the plans' runtime. If the environment's default is older, use the image's nvm to install it.
if ! node -v 2>/dev/null | grep -q '^v24'; then
  NVM_SH="${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  if [ -s "$NVM_SH" ]; then
    # shellcheck disable=SC1090
    . "$NVM_SH"; nvm install 24; nvm alias default 24; nvm use 24
  else
    echo "codex-setup: Node.js 24 not found and no nvm; choose Node 24 in the Codex environment settings" >&2
    exit 1
  fi
fi
if ! node -v 2>/dev/null | grep -q '^v24\.'; then
  echo "codex-setup: Node.js 24 is required; setup did not select it" >&2
  exit 1
fi
node -v

if ! command -v pg_ctlcluster >/dev/null 2>&1 || ! ls /usr/lib/postgresql/16/bin/postgres >/dev/null 2>&1; then
  "${sandbox_root_cmd[@]}" apt-get update -y
  # Ubuntu 24.04 ships these exact packages. Other images must provide them;
  # never substitute their default PostgreSQL version or add package repositories.
  "${sandbox_root_cmd[@]}" apt-get install -y --no-install-recommends postgresql-16 postgresql-16-postgis-3 postgresql-contrib
fi

bash "$(dirname "$0")/codex-start-db.sh"

# Pin administrative commands to the local sandbox cluster, independent of a
# developer's default database, user or service settings. Never prompt for a key.
unset PGHOSTADDR PGSERVICE PGSERVICEFILE
sandbox_psql=(psql -X --no-password -h /var/run/postgresql -p 5432 -U postgres -d postgres -v ON_ERROR_STOP=1 -At)
sandbox_pg_version=$("${sandbox_postgres_cmd[@]}" "${sandbox_psql[@]}" -c 'SHOW server_version_num')
if [[ ! "$sandbox_pg_version" =~ ^16[0-9]{4}$ ]]; then
  echo "codex-setup: the local server must be PostgreSQL 16; setup did not verify it" >&2
  exit 1
fi
sandbox_postgis=$("${sandbox_postgres_cmd[@]}" "${sandbox_psql[@]}" -c "SELECT default_version FROM pg_available_extensions WHERE name = 'postgis'")
if [[ "$sandbox_postgis" != 3.* ]]; then
  echo "codex-setup: PostGIS 3 must be available to PostgreSQL 16" >&2
  exit 1
fi

# Sandbox role and databases (match .env.example). Tests create their own sah_test_<run id> databases through the
# maintenance connection, so only the role needs CREATEDB; SUPERUSER is needed for CREATE EXTENSION postgis.
sandbox_role_exists=$("${sandbox_postgres_cmd[@]}" "${sandbox_psql[@]}" -c "SELECT 1 FROM pg_roles WHERE rolname = 'sah'")
if [ -z "$sandbox_role_exists" ]; then
  "${sandbox_postgres_cmd[@]}" "${sandbox_psql[@]}" -c "CREATE ROLE sah LOGIN SUPERUSER PASSWORD 'sah_local_only'"
fi
sandbox_db_exists=$("${sandbox_postgres_cmd[@]}" "${sandbox_psql[@]}" -c "SELECT 1 FROM pg_database WHERE datname = 'sah_dev'")
if [ -z "$sandbox_db_exists" ]; then
  "${sandbox_postgres_cmd[@]}" createdb --no-password -h /var/run/postgresql -p 5432 -U postgres -O sah sah_dev
fi

if [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; fi
echo "codex-setup: PostgreSQL 16 + PostGIS ready; DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@localhost:5432/postgres"
