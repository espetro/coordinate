#!/usr/bin/env bash
# Board fixture smoke: run the compiled coordinate binary against a loopback
# Board fixture and exercise claim -> settle. This is a standalone script so
# it can be used as an assay scenario target or called from the native smoke
# battery. It exercises the compiled binary's node:http transport, JSON
# parsing, BoardError handling, and the bridge's claim/settle logic.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${1:-$ROOT/dist/coordinate-0.7.4-darwin-arm64}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

step() { printf 'fixture-smoke: %s\n' "$1"; }

export COORDINATE_DB="$TMP/queue.db"
export COORDINATE_CONFIG="$TMP/config.toml"
export COORDINATE_MACHINE="fixture"
export XDG_STATE_HOME="$TMP/state"
export XDG_CONFIG_HOME="$TMP/conf"
export BOARD_TIMEOUT_MS="5000"
: > "$COORDINATE_CONFIG"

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

step "board status reports configured"
OUT="$("$BIN" board status)"
echo "$OUT" | grep -q '"configured":true'
echo "$OUT" | grep -q '"actor"'

step "board claim refuses without BOARD_URL"
if env -u BOARD_URL "$BIN" board claim >/dev/null 2>&1; then
  echo "fixture-smoke: board claim without BOARD_URL must exit 1" >&2
  exit 1
fi

step "board claim takes a ready task"
CLAIM_OUT="$("$BIN" board claim)"
echo "$CLAIM_OUT" | grep -q '"claimed":true'
JID="$(echo "$CLAIM_OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin)["job"])')"
TASK_ID="$(echo "$CLAIM_OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin)["task"])')"
[ -n "$JID" ] && [ "$JID" != "null" ] || { echo "fixture-smoke: board claim must return job id" >&2; exit 1; }
[ -n "$TASK_ID" ] && [ "$TASK_ID" != "null" ] || { echo "fixture-smoke: board claim must return task id" >&2; exit 1; }

step "board tasks lists the claimed task"
"$BIN" board tasks | grep -q "\"task\":\"$TASK_ID\""

step "board flush reports no pending"
"$BIN" board flush | grep -q '"sent":0'
"$BIN" board flush | grep -q '"pending":0'

step "board claim again returns nothing"
CLAIM_OUT2="$("$BIN" board claim)"
echo "$CLAIM_OUT2" | grep -q '"claimed":false'

step "fixture stops"
kill "$FIXTURE_PID" 2>/dev/null || true
wait "$FIXTURE_PID" 2>/dev/null || true

printf 'fixture-smoke: all checks passed\n'
