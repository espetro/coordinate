#!/usr/bin/env bash
# Real Board smoke: the compiled coordinate binary claims a task from the
# canonical Board through the provider adapter and settles it. This is the
# gate that proves the whole chain works against the real thing: the compiled
# binary's child-process provider transport, the NDJSON protocol, the
# adapter's official @vercel/board SDK calls, TLS trust against the real
# board, and the epoch/token fencing on a live service.
#
# The run leaves the board as it found it: it creates a task, drains the
# channel, and completes everything it claimed.
#
# Usage: scripts/real-board-smoke.sh <binary>
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${1:-$ROOT/dist/coordinate-0.7.4-darwin-arm64}"
ADAPTER="${COORDINATE_PROVIDER_ADAPTER:-$ROOT/packages/coordinate-provider-vercel-board/dist/adapter.js}"
BOARD_URL="${BOARD_URL:-https://ovhcloud.tail876c20.ts.net:8445/api/board}"
CHANNEL="${BOARD_CHANNEL:-coordinate/test}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

step() { printf 'real-board-smoke: %s\n' "$1"; }

export COORDINATE_DB="$TMP/queue.db"
export COORDINATE_CONFIG="$TMP/config.toml"
export COORDINATE_MACHINE="realsmoke"
export XDG_STATE_HOME="$TMP/state"
export XDG_CONFIG_HOME="$TMP/conf"
export BOARD_URL
: > "$COORDINATE_CONFIG"

if [ ! -f "$ADAPTER" ]; then
  echo "real-board-smoke: the adapter is not built at $ADAPTER" >&2
  echo "real-board-smoke: build it with pnpm -C packages/coordinate-provider-vercel-board build" >&2
  exit 1
fi

step "the board answers"
curl -s --max-time 15 "$BOARD_URL" > "$TMP/discovery.json"
grep -q '"version"' "$TMP/discovery.json" || { echo "real-board-smoke: no discovery at $BOARD_URL" >&2; exit 1; }

step "a task is created on the board"
TASK_ID="$(cd "$ROOT/packages/coordinate-provider-vercel-board" && BOARD_URL="$BOARD_URL" BOARD_CHANNEL="$CHANNEL" node --experimental-strip-types scripts/create-task.ts)"
[ -n "$TASK_ID" ] || { echo "real-board-smoke: the task was not created" >&2; exit 1; }

export COORDINATE_PROVIDER="vercel-board"
export COORDINATE_PROVIDER_COMMAND="$(node -e 'process.stdout.write(JSON.stringify([process.execPath, process.argv[1]]))' "$ADAPTER")"
export COORDINATE_PROVIDER_SCOPE="$CHANNEL"
export COORDINATE_PROVIDER_LEASE="120"

step "provider status reaches the board"
OUT="$("$BIN" provider status)"
echo "$OUT" | grep -q '"configured":true'
echo "$OUT" | grep -q '"provider":"vercel-board"'

step "the daemon starts"
"$BIN" daemon > "$TMP/daemon.log" 2>&1 &
DAEMON_PID=$!
for i in {1..50}; do
  if "$BIN" health 2>/dev/null | grep -q "daemon up"; then break; fi
  sleep 0.2
done
"$BIN" health | grep -q "daemon up" || { echo "real-board-smoke: the daemon did not come up" >&2; cat "$TMP/daemon.log" >&2; exit 1; }

step "the daemon claims the task from the board and runs it"
# The daemon's provider fiber does the claiming, running and settling: that is
# the path that ships. The wait is bounded: a claim that never arrives is a
# failure, not a hang.
CLAIMED_TASK=""
JID=""
for i in {1..90}; do
  TASK_JSON="$("$BIN" provider tasks 2>/dev/null || true)"
  CLAIMED_TASK="$(printf '%s' "$TASK_JSON" | node -e '
const data = require("fs").readFileSync(0, "utf-8").trim();
if (!data) process.exit(0);
const rows = data.split("\n").map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
for (const r of rows) {
  if (r.state === "running" || r.state === "claimed") {
    console.log(r.task || "");
    break;
  }
}
' 2>/dev/null || true)"
  if [ -n "$CLAIMED_TASK" ]; then break; fi
  sleep 1
done
[ -n "$CLAIMED_TASK" ] || { echo "real-board-smoke: the daemon never claimed a task" >&2; cat "$TMP/daemon.log" >&2; exit 1; }

step "the job runs and the claim settles"
STATE=""
for i in {1..90}; do
  STATE="$("$BIN" provider tasks | node -e '
const claimedTask = process.argv[1];
const data = require("fs").readFileSync(0, "utf-8").trim();
if (!data) process.exit(0);
const rows = data.split("\n").map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
for (const r of rows) {
  if (r.task === claimedTask) {
    console.log(r.state || "");
    break;
  }
}
' "$CLAIMED_TASK" 2>/dev/null || true)"
  if [ "$STATE" = "completed" ] || [ "$STATE" = "failed" ] || [ "$STATE" = "claim_lost" ]; then break; fi
  sleep 1
done
[ "$STATE" = "completed" ] || { echo "real-board-smoke: the task did not settle (state: $STATE)" >&2; cat "$TMP/daemon.log" >&2; exit 1; }

step "the board records the claimed task as completed"
"$BIN" provider tasks | grep -q "\"task\":\"$CLAIMED_TASK\""

step "the outbox is empty"
"$BIN" provider flush | grep -q '"pending":0'

step "cleanup: the channel is drained"
# Every task the run left ready is claimed and completed, so a repeated run
# does not pile up work on the board.
cd "$ROOT/packages/coordinate-provider-vercel-board" && BOARD_URL="$BOARD_URL" BOARD_CHANNEL="$CHANNEL" node --experimental-strip-types scripts/drain-channel.ts 2>&1 || true

step "the daemon stops"
kill "$DAEMON_PID" 2>/dev/null || true
wait "$DAEMON_PID" 2>/dev/null || true

printf 'real-board-smoke: all checks passed\n'
