---
name: coordinate
description: "Durable per-device job/session queue (SQLite + single binary). Use when enqueueing background or batch work that must be tracked and retried, bounding concurrency per machine/repo, parking jobs until an event, or tracking headless jobs with an event feed. Interactive work stays with your own threads; coordinate is for the queue."
---

# coordinate

Durable local job queue: a job is one SQLite row plus a process the daemon spawns. Single static binary, no service dependencies, per-device database.

## When to use it

- Batch or overflow work beyond a session's parallelism: enqueue everything, let caps drain it.
- Jobs that must survive a reboot or an agent crash: queue state is SQLite (WAL), leases are reaped, attempts retry.
- Concurrency caps: `--slot` names a scarce resource (machine, repo, tool class); the daemon claims at most the configured count per slot.
- Ordering: `--wait-on <event>` parks a job until `release <event>` frees it. Finishing a job releases only its `tool:` slot waiters, so a `--wait-on` job always needs an explicit `release`; it is never woken because another job finished.
- Delegation to another agent: `coordinate enqueue --acp <agent> --cwd . --prompt '<task>' --follow`.
- Visibility without babysitting: `coordinate events --follow` streams transitions; `coordinate forward --exec '<cmd>'` pipes them into any external tool.

## Install

```
curl -fsSL https://raw.githubusercontent.com/espetro/coordinate/main/install.sh | sh
mise use -g github:espetro/coordinate        # alternative
```

Binary lands in `~/.local/bin/coordinate`. Per-device DB defaults to `$XDG_STATE_HOME/coordinate/queue.db`; override with `COORDINATE_DB`. Never share one DB file across machines. Each device runs its own queue.

## Core verbs

```
coordinate setup [--all|--service|--guard|--seats] [--dry-run]  # no flags: report what is wired up
coordinate wait JOB_ID [--timeout 30m]  # print output until the job ends; 0 done, 1 not done, 124 timeout
coordinate acp list / acp check AGENT  # agents --acp accepts, and a handshake test
coordinate metrics [--since 24h|7d|all] [--json]  # how much work went through the queue
coordinate prune [--older-than 30d] [--dry-run] [--vacuum]  # delete finished history now
coordinate send OWNER MESSAGE [--at 15m] / inbox [OWNER] [--peek] / inbox --ack ID
coordinate enqueue [--cwd DIR] [--repo KEY] [--priority N] [--slot NAME]
                   [--wait-on EVENT] [--max-attempts N] [--max-runtime 90s]
                   [--run-at 15m] [--shell] -- <cmd...>
coordinate status [JOB_ID]      # one job as JSON, payload decoded
coordinate logs JOB_ID [--attempt N] [--json] [--follow]
                               # the captured stdout/stderr of the job's attempts
coordinate why JOB_ID [--json] # live state, blockers, next step, log pointers
coordinate health [--json]     # one fixed summary object (daemon, caps, counts)
coordinate jobs                # human table by default; --json for the machine records
                               # --watch repaints the table every second
                               # flags: --status a,b --kind a,b --search TEXT
                               #        --sort id|created|priority|status|runtime --asc|--desc --limit N
coordinate stats                # {"queued":N,...}
coordinate events [--follow] [--since ID] [--job ID] [--kind a,b] [--search TEXT]
coordinate forward --exec '<cmd>' [--kinds k1,k2] [--interval S] [--once]
coordinate wait-on JOB_ID EVENT / release EVENT
coordinate cancel JOB_ID
coordinate dead retry JOB_ID   # --all requeues every failed and dead job, cancelled ones included
coordinate cap show                # {"machine_cap":N,"repo_cap":N,"running":N}
coordinate cap set --machine-cap N [--repo-cap N] [--force]
coordinate daemon               # claim loop; run under tmux/service, one per machine
coordinate lease acquire KEY [--cost N] [--wait 60s] [--owner ID]  # grant JSON on stdout
coordinate lease release GRANT_ID / lease refresh GRANT_ID / lease cancel WAIT_ID
coordinate lease list / lease waits   # live state as NDJSON
```

- `enqueue --follow` waits for the job: output on stdout, exit 0 only when it is `done`.
- `enqueue --shell` takes ONE quoted string run through the platform shell (`/bin/sh`, `cmd.exe` on Windows); without it args are exec'd directly.
- Higher `--priority` claims first, then the older job. Without aging a high-priority backlog can starve low priorities; `config.toml` `[scheduler] aging = "linear"` (off by default) boosts waiting jobs up to `aging_ceiling`. `--run-at 15m` or `--run-at 2026-11-23T18:00:00Z` holds a job until that time (it does not raise its priority). `--repo` serializes jobs touching the same repo; an empty `--repo ""` skips the repo key, and the default key is the working directory.
- `forward` calls `--exec '<cmd>'` once per event: event JSON on stdin, `{message}` in the command substituted with a one-line summary. Cursor file under `$XDG_STATE_HOME/coordinate/forward-cursor` makes restarts resume without replaying.
- `coordinate jobs --json` is the machine surface: one v1 JSON record per line, with the payload decoded once and epoch-second timestamps, so `jq` and `while read` consume it directly. The default output is a human table, which is not the machine contract. `docs/machine-schema.md` is the published contract.
- Every cmd attempt's stdout and stderr are captured into files under the state directory (`logs/<job>-<attempt>.*.log`); the durable `job_logs` table links job, attempt and paths. `coordinate logs JOB_ID` reads them, `--json` gives paths and byte counts without the output. Events carry the paths, never the output.
- `coordinate why JOB_ID` explains a job from the live rows: what holds it (waiting event, saturated cap, spent budget), the next step and the log pointers. `coordinate health --json` gives scripts and panels one fixed summary object.
- `coordinate tui` is the human triage screen (arrows move, `/` filters, `s` sort, `f` state, enter details, `x` cancel, `R` retry, `e` release, `q` quit). It needs a terminal and refuses a pipe. Agents should not scrape it: the machine surfaces above are the contract.
- Daemon claims `cmd` and `acp` jobs, heartbeats leases and reaps dead owners. Only an expired lease is retried, up to `--max-attempts`, then the job is `dead`. A job that exits non-zero goes to `failed` and stays there until `dead retry` revives it.
- The concurrency caps are runtime-adjustable: `coordinate cap set --machine-cap N` writes the value into the queue DB and the daemon re-reads it on every claim, so raising the cap starts queued jobs with no daemon restart, and lowering it never interrupts running jobs (claims pause until the count drains). `--force` accepts a decrease below the current running count.

## Messages and retention

A job's owner id is `job:<id>`. Inside a job, `coordinate inbox` reads its own mail; acknowledge a message you acted on with `inbox --ack ID`. Mail to a parked job queues it again, and a job that starts with unread mail is told so in its prompt (ACP) or stderr log (cmd).

Finished jobs, events and logs are deleted 30 days after their last event (`[retention] ttl`, `"off"` to keep them). Copy anything you need for longer.

## Restarts

Queued and parked jobs survive a daemon restart or upgrade, but a restart can interrupt running ones. An interrupted job runs again only if it has attempts left, otherwise it becomes `dead`. Restart or upgrade when no jobs are running.

## Watching dispatched jobs

Queue jobs outlive your turn. After enqueueing work you must follow up on, arm a wake-up mechanism **before ending the turn**. Never leave running jobs unwatched:

- **Same device**: `forward --exec` can page a sink you control (chat webhook, `t3 thread send` to a thread on the same T3 environment, a status file your monitor tails).
- **Remote device**: you cannot push events across environments (`t3 thread send` only reaches threads on its own T3 environment). The reliable pattern is **pull**: arm a scheduled task/interval watchdog that ssh-checks `coordinate stats`/`status` on the remote, acts on terminal transitions (merge the worktree branch, `dead retry`, re-dispatch), and disables itself when the queue is clear.
- Ending a turn with queued/running jobs and no armed watchdog is a process bug: the workstream's completion will go unnoticed.

## Tool leases

`coordinate lease acquire` meters any scarce resource, job or no job: heavy tool runs (vitest, tsc, cargo), deploys, devices. The key is a weighted semaphore sized by `[slots]` in config.toml; saturated keys queue waiters in a durable FIFO so every run is eventually granted. Use it for any heavy command you run yourself, enqueued or not:

```
grant=$(coordinate lease acquire tool:tsc:$(git rev-parse --git-common-dir 2>/dev/null || pwd) --cost 2 --wait 120s | jq -r .grant_id) || exit $?
# ... run the heavy command ...
coordinate lease release "$grant"
```

The easier path is `coordinate run`, which classifies, acquires, babysits and releases in one wrapper. Use it for every heavy command you run yourself, inside or outside the queue:

```
coordinate run -- vitest run
coordinate run -- pnpm tsc --noEmit
```

It exits with the tool's own code, passes unmatched commands straight through, and prints `waiting for <key>` on stderr when it queues. Default heavy classes (vitest/jest/playwright, tsc/vite, cargo, docker, package-manager installs) serialize per project out of the box; raise parallelism in `config.toml` `[slots]`, e.g. `"tool:vitest:*" = 4`. Heavy runs inside enqueued jobs are already leased by the daemon at spawn, so do not wrap those again.

Exit 3 means the wait timed out, exit 4 cancelled or ungrantable. Stay alive while the tool runs: the default owner is your parent process, and dead owners are reaped (leases released, waits cancelled). The TTL (`COORDINATE_LEASE_S`, 30s) is the backstop; long runs heartbeat with `lease refresh`.

## Seats and the audit

Every resident agent session on a machine is either queued, seated, parked by coordinate, or reported as drift. `coordinate audit` is the ground truth: it walks the process table and classifies each agent process as `queued`, `seated`, `parked`, `unseated-t3` or `ad-hoc`, from the process group, the parent chain and the queue's own rows. It is report-only: it never signals a process and never changes a lease.

```
coordinate audit                # human table plus a summary line
coordinate audit --json         # one record per row, then a summary object
coordinate audit --drift-only   # only the sessions nobody admitted
```

`unseated-t3` and `ad-hoc` are drift: sessions that hold no coordinate capacity. Under `[observability] mode = "full"` in `config.toml`, the daemon runs the audit itself every lease TTL and emits a `session_drift` event when the drift set changes, so the feed records drift without anyone asking. The default mode is `queue-only`: coordinate records only what it admitted, and the daemon does not audit. `COORDINATE_OBSERVABILITY=full` turns full mode on for one run without editing the config.

A seat is a lease on the device budget (`machine:<name>`), so seats and queued jobs compete for the same capacity. `coordinate run --fail-fast --label L -- CMD` takes a seat, runs the command and releases it, exiting 4 with `{"error":"seat_unavailable"}` instead of queueing when the budget is full. That is the shape the T3 provider wrapper (`scripts/coordinate-seat`) uses, so every session T3 starts holds a seat for its lifetime, whatever path started it.

## ACP agent sessions

`enqueue --acp <agent> --cwd <dir> --prompt <text>` queues one turn of a coding agent over the Agent Client Protocol. Built-in names are `claude` and `codex` (through their ACP adapter packages), `cursor`, `devin`, `kimi`, `maki` and `opencode`; check `coordinate acp list` for what is installed. Add others in `agents.json` next to `config.toml`, or pass `--registry FILE` to use only that file.

- The reply and one line per tool call land in the job's stdout log; `--follow` or `wait` prints them.
- Tool permission requests are refused unless the job has `--permission allow` (or `[acp] permission = "allow"`). The outcome says how many were refused. Grant it only for work the agent may do unattended.
- A turn can run for up to an hour; set `--max-runtime` for less.
- The `sessionId` is saved in the job payload as soon as it exists, so a retried attempt resumes the same session with `session/load`.

## Verified platforms

linux-x64 (gnu + musl static), darwin-arm64. darwin-x64 and windows-x64 build in CI; windows-x64 gets a best-effort smoke pass per release. All latency/RSS claims in the docs are SQLite-on-Linux measurements.
