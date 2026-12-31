#!/usr/bin/env bash
# Board fixture smoke: run the compiled coordinate binary against a loopback
# Board fixture and exercise claim -> settle through the provider adapter.
# This is a standalone script so it can be used as an assay scenario target or
# called from the native smoke battery. It exercises the compiled binary's
# child-process provider transport, the NDJSON protocol, the adapter's
# @vercel/board calls against a real Board-shaped HTTP surface, and the
# bridge's claim/settle logic.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${1:-$ROOT/dist/coordinate-0.7.4-darwin-arm64}"
ADAPTER="${COORDINATE_PROVIDER_ADAPTER:-$ROOT/packages/coordinate-provider-vercel-board/dist/adapter.js}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

step() { printf 'fixture-smoke: %s\n' "$1"; }

export COORDINATE_DB="$TMP/queue.db"
export COORDINATE_CONFIG="$TMP/config.toml"
export COORDINATE_MACHINE="fixture"
export XDG_STATE_HOME="$TMP/state"
export XDG_CONFIG_HOME="$TMP/conf"
: > "$COORDINATE_CONFIG"

if [ ! -f "$ADAPTER" ]; then
  echo "fixture-smoke: the adapter is not built at $ADAPTER" >&2
  echo "fixture-smoke: build it with pnpm -C packages/coordinate-provider-vercel-board build" >&2
  exit 1
fi

step "fixture starts"
BOARD_URL_FILE="$TMP/board-url.txt"
NODE_NO_WARNINGS=1 node "$ROOT/scripts/board-fixture.ts" "$BOARD_URL_FILE" &
FIXTURE_PID=$!
for i in {1..50}; do
  if [ -f "$BOARD_URL_FILE" ]; then break; fi
  sleep 0.1
done
BOARD_URL="$(cat "$BOARD_URL_FILE")"
export BOARD_URL

# The core talks to the provider through a child process that speaks the
# newline-delimited JSON protocol. The adapter is that child.
export COORDINATE_PROVIDER="vercel-board"
export COORDINATE_PROVIDER_COMMAND="$(node -e 'process.stdout.write(JSON.stringify([process.execPath, process.argv[1]]))' "$ADAPTER")"

step "provider status reports the configured provider"
OUT="$("$BIN" provider status)"
echo "$OUT" | grep -q '"configured":true'
echo "$OUT" | grep -q '"provider":"vercel-board"'

step "provider claim takes a ready task"
CLAIM_OUT="$("$BIN" provider claim)"
echo "$CLAIM_OUT" | grep -q '"claimed":true'
JID="$(echo "$CLAIM_OUT" | node -e 'const d=require("fs").readFileSync(0,"utf-8").trim(); if(!d)process.exit(1); console.log(JSON.parse(d).job)')"
TASK_ID="$(echo "$CLAIM_OUT" | node -e 'const d=require("fs").readFileSync(0,"utf-8").trim(); if(!d)process.exit(1); console.log(JSON.parse(d).task)')"
[ -n "$JID" ] && [ "$JID" != "null" ] || { echo "fixture-smoke: provider claim must return job id" >&2; exit 1; }
[ -n "$TASK_ID" ] && [ "$TASK_ID" != "null" ] || { echo "fixture-smoke: provider claim must return task id" >&2; exit 1; }

step "provider tasks lists the claimed task"
"$BIN" provider tasks | grep -q "\"task\":\"$TASK_ID\""

step "provider flush reports no pending"
"$BIN" provider flush | grep -q '"sent":0'
"$BIN" provider flush | grep -q '"pending":0'

step "provider claim again returns nothing"
CLAIM_OUT2="$("$BIN" provider claim)"
echo "$CLAIM_OUT2" | grep -q '"claimed":false'

step "fixture stops"
kill "$FIXTURE_PID" 2>/dev/null || true
wait "$FIXTURE_PID" 2>/dev/null || true

printf 'fixture-smoke: all checks passed\n'
