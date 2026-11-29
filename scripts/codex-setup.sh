#!/usr/bin/env bash
# Codex cloud environment setup for the Online Cook Portal. Codex runs it once per task container, with internet access,
# before the agent starts. It installs PostgreSQL 16 with PostGIS (the plans' database), creates the sandbox role and
# databases, and installs npm dependencies if the workspace exists yet. Synthetic sandbox credentials only: never put a
# Stripe key or any other secret here.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

if ! command -v pg_ctlcluster >/dev/null 2>&1 || ! ls /usr/lib/postgresql/16/bin/postgres >/dev/null 2>&1; then
  $SUDO apt-get update -y
  # Ubuntu 24.04 ships PostgreSQL 16 and PostGIS 3 for it.
  $SUDO apt-get install -y --no-install-recommends postgresql-16 postgresql-16-postgis-3 postgresql-contrib
fi

bash "$(dirname "$0")/codex-start-db.sh"

# Node.js 24 is the plans' runtime. If the environment's default is older, use the image's nvm to install it.
if ! node -v 2>/dev/null | grep -q '^v24'; then
  NVM_SH="${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  if [ -s "$NVM_SH" ]; then
    # shellcheck disable=SC1090
    . "$NVM_SH"; nvm install 24; nvm alias default 24; nvm use 24
  else
    echo "codex-setup: Node.js 24 not found and no nvm; choose Node 24 in the Codex environment settings" >&2
  fi
fi
node -v

# Sandbox role and databases (match .env.example). Tests create their own sah_test_<run id> databases through the
# maintenance connection, so only the role needs CREATEDB; SUPERUSER is needed for CREATE EXTENSION postgis.
$SUDO -u postgres psql -v ON_ERROR_STOP=1 -tc "SELECT 1 FROM pg_roles WHERE rolname = 'sah'" | grep -q 1 || \
  $SUDO -u postgres psql -v ON_ERROR_STOP=1 -c "CREATE ROLE sah LOGIN SUPERUSER PASSWORD 'sah_local_only'"
$SUDO -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname = 'sah_dev'" | grep -q 1 || \
  $SUDO -u postgres createdb -O sah sah_dev

if [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; fi
echo "codex-setup: PostgreSQL 16 + PostGIS ready; DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@localhost:5432/postgres"
