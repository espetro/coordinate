#!/usr/bin/env bash
# Native smoke battery: run the compiled ELF through the verb paths that the
# Node test suite cannot reach. The 0.7.0 daemon died here (an absent optional
# positional arrives as null and the native type claim rejects it), so every
# optional-arg verb and the daemon start path are exercised on purpose.
# The provider verbs are exercised against a real HTTP board fixture through
# the adapter, so the compiled binary's child-process provider transport, the
# NDJSON protocol, the adapter's SDK calls and the bridge's claim/settle logic
# are verified on the artifact.
# Usage: scripts/native-smoke.sh <binary>
set -euo pipefail

BIN="${1:?usage: native-smoke.sh <binary>}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export COORDINATE_DB="$TMP/queue.db"
export COORDINATE_CONFIG="$TMP/config.toml"
export COORDINATE_MACHINE="smoke"
export XDG_STATE_HOME="$TMP/state"
export XDG_CONFIG_HOME="$TMP/conf"
: > "$COORDINATE_CONFIG"

step() { printf 'smoke: %s\n' "$1"; }

# Every verb answers --help without touching the DB.
for verb in enqueue status jobs wait-on release cancel run lease send inbox agent logs why health stats cap events forward dead audit tui doctor daemon service provider; do
  step "$verb --help"
  "$BIN" "$verb" --help >/dev/null
done

step "root --help"
"$BIN" --help >/dev/null

step "no args exits 1"
if "$BIN" >/dev/null 2>&1; then
  echo "smoke: no-args must exit 1" >&2
  exit 1
fi

step "unknown verb exits 1 with a suggestion"
if "$BIN" statu >/dev/null 2>&1; then
  echo "smoke: unknown verb must exit 1" >&2
  exit 1
fi

step "enqueue -> status round trip"
JID="$("$BIN" enqueue --cwd "$TMP" -- true)"
"$BIN" status "$JID" | grep -q '"status": "queued"'

step "enqueue without -- captures a dash-leading command"
"$BIN" enqueue --cwd "$TMP" ls -la >/dev/null

step "status with no id lists rows (optional id arg)"
"$BIN" status >/dev/null

step "jobs --json lists rows"
"$BIN" jobs --json >/dev/null

step "events with no filter and with --job 0 (numeric option)"
"$BIN" events >/dev/null
"$BIN" events --job 0 >/dev/null

step "lease acquire/release (required positional)"
GRANT="$("$BIN" lease acquire tool:smoke --cost 1 | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf-8")).grant_id)')"
"$BIN" lease release "$GRANT" >/dev/null

step "lease list/waits (group verbs, no positionals)"
"$BIN" lease list >/dev/null
"$BIN" lease waits >/dev/null

step "cap show/set (group verbs with options)"
"$BIN" cap show >/dev/null
"$BIN" cap set --machine-cap 8 >/dev/null

step "dead retry --all (optional id + bool)"
"$BIN" dead retry --all >/dev/null

step "agent register/heartbeat/unregister (group verbs)"
"$BIN" agent register smoke-agent >/dev/null
"$BIN" agent heartbeat smoke-agent >/dev/null
"$BIN" agent unregister smoke-agent >/dev/null

step "inbox with no owner fails cleanly (optional positional)"
if "$BIN" inbox >/dev/null 2>&1; then
  echo "smoke: inbox with no owner must exit non-zero" >&2
  exit 1
fi
"$BIN" inbox "agent:smoke-agent" >/dev/null 2>&1 || true

step "daemon starts and stays up (the 0.7.0 failure)"
"$BIN" daemon &
DAEMON_PID=$!
sleep 3
if ! kill -0 "$DAEMON_PID" 2>/dev/null; then
  echo "smoke: daemon exited within 3s of start" >&2
  wait "$DAEMON_PID" || true
  exit 1
fi
"$BIN" health | grep -q "daemon up"
kill "$DAEMON_PID" 2>/dev/null || true
wait "$DAEMON_PID" 2>/dev/null || true

step "daemon restart hands off"
"$BIN" daemon >/dev/null 2>&1 &
DAEMON_PID=$!
sleep 2
RESTART_JSON="$("$BIN" daemon restart)"
NEW_PID="$(printf '%s' "$RESTART_JSON" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf-8")).newPid)')"
sleep 2
"$BIN" health | grep -q "daemon up"
# The replacement daemon pid came from the restart record we just parsed.
kill "$NEW_PID" 2>/dev/null || true

step "daemon --help does not touch the running daemon"
"$BIN" daemon --help >/dev/null

# --- preemption on the compiled artifact ---
# The preemption verbs are the ones where the native parser's absent-option
# value ("" for a value option, not undefined) decides the behaviour: an
# absent --priority must not read as priority 0. The battery exercises the
# whole chain on the artifact: request, commit by the daemon, requeue.

step "preempt --help"
"$BIN" preempt --help >/dev/null

step "preempt lists candidates with no arguments"
"$BIN" preempt >/dev/null

step "preempt --margin is honoured"
"$BIN" preempt --margin 100 >/dev/null

step "preempt requests a running job and the daemon commits it"
# A script that outlives its welcome: the daemon owns the child, so the CLI
# only records the intent and the daemon does the killing.
LONG_SCRIPT="$TMP/long.sh"
printf '#!/bin/sh\nwhile true; do echo tick >> %s/ticks.log; sleep 1; done\n' "$TMP" > "$LONG_SCRIPT"
chmod +x "$LONG_SCRIPT"
"$BIN" enqueue --repo "smoke-repo" --priority 1 -- "$LONG_SCRIPT" >/dev/null

COORDINATE_PREEMPT_POLL_S=1 "$BIN" daemon >"$TMP/preempt-daemon.log" 2>&1 &
PREEMPT_DAEMON_PID=$!
# The daemon needs a moment to claim and spawn the job.
for _ in $(seq 1 40); do
  if "$BIN" jobs --json | grep -q '"status":"running"'; then break; fi
  sleep 0.25
done
if ! "$BIN" jobs --json | grep -q '"status":"running"'; then
  echo "smoke: the preempt battery's job never started" >&2
  cat "$TMP/preempt-daemon.log" >&2
  kill "$PREEMPT_DAEMON_PID" 2>/dev/null || true
  exit 1
fi

PREEMPT_JID="$("$BIN" jobs --json | node -e 'const lines=require("fs").readFileSync(0,"utf-8").trim().split("\n").filter(Boolean).map((l)=>JSON.parse(l));const r=lines.find((x)=>x.status==="running");console.log(r?r.id:"")')"
if [ -z "$PREEMPT_JID" ]; then
  echo "smoke: the preempt battery found no running job" >&2
  kill "$PREEMPT_DAEMON_PID" 2>/dev/null || true
  exit 1
fi

# --dry reports without touching the job.
DRY_OUT="$("$BIN" preempt "$PREEMPT_JID" --dry)"
case "$DRY_OUT" in
  *'"would_preempt"'*) ;;
  *) echo "smoke: preempt --dry did not report: $DRY_OUT" >&2; exit 1 ;;
esac
if ! "$BIN" jobs --json | grep -q '"status":"running"'; then
  echo "smoke: preempt --dry changed the job" >&2
  exit 1
fi

# The real request records the intent and the daemon commits it.
REQ_OUT="$("$BIN" preempt "$PREEMPT_JID")"
case "$REQ_OUT" in
  *'"preempt_requested"'*) ;;
  *) echo "smoke: preempt did not record the request: $REQ_OUT" >&2; exit 1 ;;
esac
COMMITTED=0
for _ in $(seq 1 60); do
  if "$BIN" jobs --json | grep -q '"preemptions":[1-9]'; then COMMITTED=1; break; fi
  sleep 0.25
done
if [ "$COMMITTED" -ne 1 ]; then
  echo "smoke: the daemon never committed the preempt request" >&2
  cat "$TMP/preempt-daemon.log" >&2
  kill "$PREEMPT_DAEMON_PID" 2>/dev/null || true
  exit 1
fi
kill "$PREEMPT_DAEMON_PID" 2>/dev/null || true
wait "$PREEMPT_DAEMON_PID" 2>/dev/null || true

# --- provider verbs against a real HTTP board fixture ---
# This exercises the compiled binary's child-process provider transport, the
# NDJSON protocol, the adapter's official SDK calls, and epoch/token fencing on
# the artifact itself. The battery lives in its own script so assay can run it
# as a scenario too.

step "provider fixture smoke"
bash scripts/board-fixture-smoke.sh "$BIN"

printf 'smoke: all checks passed\n'
