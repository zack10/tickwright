#!/bin/sh
# First start: writes .env.prod with random passwords and keys, then starts the stack.
#   sh scripts/setup.sh             write .env.prod if there is none, and start
#   sh scripts/setup.sh --no-start  only write it
# An existing .env.prod is never changed: its ENCRYPTION_KEY is what reads the stored credentials.
set -eu
cd "$(dirname "$0")/.."
env_file="${ENV_FILE:-.env.prod}"

if [ -e "$env_file" ]; then
  echo "$env_file exists: left as it is."
else
  umask 077
  data="${AGENT_DATA_DIR:-$HOME/tickwright-data}"
  mkdir -p "$data/generated-code"
  # Hex only: the passwords go into URLs.
  secret() { head -c "$1" /dev/urandom | od -An -v -tx1 | tr -d ' \n'; }
  sed -e 's/\r$//' \
    -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(secret 24)|" \
    -e "s|^RABBITMQ_PASSWORD=.*|RABBITMQ_PASSWORD=$(secret 24)|" \
    -e "s|^API_AUTH_TOKEN=.*|API_AUTH_TOKEN=$(secret 32)|" \
    -e "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$(secret 32)|" \
    -e "s|^AGENT_DATA_DIR=.*|AGENT_DATA_DIR=$data|" \
    .env.prod.example > "$env_file"
  echo "Wrote $env_file with new passwords, API_AUTH_TOKEN and ENCRYPTION_KEY. Keep this file."
  echo "Workspaces and results go to $data"
fi

[ "${1:-}" = "--no-start" ] && exit 0
GIT_BUILD="$(git describe --tags --always --dirty 2>/dev/null || echo unknown)" docker compose --env-file "$env_file" -f docker-compose.prod.yml up -d --build
echo "Open http://localhost:5180"
