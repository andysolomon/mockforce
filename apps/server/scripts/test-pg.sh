#!/usr/bin/env bash
# Runs the store contract suite (and any other test files given as arguments)
# against a throwaway postgres:17-alpine container on a random local port.
# The container is always removed, even when the tests fail.
#
#   scripts/test-pg.sh                          # test/store-contract.test.ts
#   scripts/test-pg.sh test/*.test.ts           # everything, Postgres cases on
#
# To use a database you already have instead, skip this script and set
# MOCKFORCE_TEST_DATABASE_URL=postgres://user:pass@host:port/db (the suite
# creates and drops its own scratch database there, so the user needs CREATEDB).
set -euo pipefail

cd "$(dirname "$0")/.."
repo_root="$(git rev-parse --show-toplevel 2>/dev/null || (cd ../.. && pwd))"

docker_cmd=(docker)
if ! docker info >/dev/null 2>&1; then
  if [ -x "$repo_root/scripts/with-docker.sh" ]; then
    docker_cmd=("$repo_root/scripts/with-docker.sh" docker)
  fi
fi

image="${MOCKFORCE_TEST_PG_IMAGE:-postgres:17-alpine}"
password="mockforce-test-$RANDOM$RANDOM"
container=""

cleanup() {
  if [ -n "$container" ]; then
    "${docker_cmd[@]}" rm -f "$container" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

container="$("${docker_cmd[@]}" run -d --rm \
  -e POSTGRES_PASSWORD="$password" \
  -e POSTGRES_USER=mockforce \
  -e POSTGRES_DB=mockforce \
  -p 127.0.0.1::5432 \
  "$image")"

port=""
for _ in $(seq 1 50); do
  port="$("${docker_cmd[@]}" port "$container" 5432/tcp 2>/dev/null | head -n1 | sed 's/.*://')"
  [ -n "$port" ] && break
  sleep 0.1
done
if [ -z "$port" ]; then
  echo "could not find the mapped Postgres port" >&2
  exit 1
fi

# The image's init phase runs a temporary server on the unix socket only, so
# probing TCP inside the container waits for the real server.
ready=""
for _ in $(seq 1 120); do
  if "${docker_cmd[@]}" exec "$container" pg_isready -h 127.0.0.1 -U mockforce -d mockforce >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ -z "$ready" ]; then
  echo "Postgres did not become ready" >&2
  "${docker_cmd[@]}" logs "$container" >&2 || true
  exit 1
fi

echo "Postgres ready on 127.0.0.1:$port (container ${container:0:12})"

# Default to the contract suite when no test files are named (flags alone are passed through).
has_file=""
for arg in "$@"; do
  case "$arg" in -*) ;; *) has_file=1 ;; esac
done
if [ -z "$has_file" ]; then
  set -- "$@" test/store-contract.test.ts
fi

export MOCKFORCE_TEST_DATABASE_URL="postgres://mockforce:$password@127.0.0.1:$port/mockforce"
node --test "$@"
