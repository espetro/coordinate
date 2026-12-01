---
title: Command reference
description: Every coordinate command, option and environment variable.
image: https://coordinated.pages.dev/docs/assets/social.png
---

# Command reference

```text
coordinate <verb> [args]
```

| Verb | What it does |
| --- | --- |
| `daemon` | Runs the claim loop on this machine. Only one daemon can run per database. A second start fails with `daemon already running (pid N)` on stderr and exit 1, unless the previous daemon's heartbeat row is stale (crashed without cleanup) |
| `daemon restart` | Starts a replacement daemon from the current binary, then stops the running one. See [Upgrades and restarts](#upgrades-and-restarts) |
| `service install [--force]` | Installs a user service that starts the daemon. See [Run as a service](#run-as-a-service) |
| `service uninstall` | Stops and removes the installed service unit |
| `service status` | Reports installed, enabled and running state by asking the system manager (`systemctl --user is-enabled`/`is-active`, or `launchctl print`) |
| `setup [--all\|--service\|--guard\|--seats] [--guard-mode warn\|block] [--dry-run] [--json]` | Shows what is wired up and what to run next. It changes only what the flags name. See [Setup](#setup) |
| `doctor` | Prints a health report: version, DB, config, daemon liveness, queue stats and the same wiring checks as `setup`. A missing piece shows its fix without failing the check; a failed check exits non-zero |
| `enqueue [options] -- <command...>` | Adds a job and prints its id |
| `enqueue --acp <agent> --cwd <dir> --prompt <text>` | Adds an ACP agent-session job; the daemon spawns the agent and drives one turn. See [ACP agent sessions](#acp-agent-sessions) |
| `wait <id> [--timeout <duration>]` | Copies the job's captured output until it ends. Exit 0 when it is `done`, 1 for any other end, 124 when the timeout passes first (the job keeps running) |
| `acp list [--json]` | Lists the agents `--acp` accepts, the command each one runs and whether it is installed |
| `acp check <agent>` | Starts the agent and runs the protocol handshake without sending a prompt. Prints one JSON object and exits non-zero when it fails |
| `status [id]` | Shows one job as pretty-printed JSON with the payload decoded. Without an id it still prints the historical tab-separated rows |
| `status --self` | Shows the job whose id is in `COORDINATE_JOB_ID` |
| `jobs [--status a,b] [--kind a,b] [--search TEXT] [--sort id\|created\|priority\|status\|runtime] [--asc\|--desc] [--limit N] [--json] [--watch]` | Lists jobs as a human table by default. With `--json` it prints the canonical v1 machine records, one JSON object per line. Use this form in agents and scripts |
| `stats` | Prints the job count per state as JSON |
| `metrics [--since 24h\|7d\|all] [--json]` | Reports the work the queue carried over a window, 7 days by default. See [Metrics](#metrics) |
| `prune [--older-than <duration>] [--dry-run] [--vacuum]` | Deletes finished jobs, events and logs past the retention period and prints the counts as JSON. See [Retention](#retention) |
| `wait-on <id> <event>` | Parks a job until the event is released |
| `release <event>` | Queues every job parked on the event |
| `cancel <id>` | Cancels a job |
| `dead retry <id>` / `dead retry --all` | Puts one failed or dead job back in the queue. `--all` requeues every one of them, including cancelled jobs, so you have to ask for it |
| `cap show` | Prints the machine cap, repo cap, running-job count and machine name as JSON. The machine name is the one the daemon recorded in the queue DB on claim, so it is correct even when `COORDINATE_MACHINE` isn't set for this command, which is common over ssh |
| `cap set --machine-cap N --repo-cap N [--force]` | Writes the runtime cap into the queue DB; the daemon reads it each time it claims a job. See [Caps](concepts.md#caps). `--force` accepts a decrease below the current running count |
| `events [--follow] [--since ID] [--job ID] [--kind a,b] [--search TEXT]` | Prints the event log, or follows it. The filters are applied server-side |
| `logs <id> [--attempt N] [--json] [--follow]` | Prints the captured output of the job's attempts. Without `--attempt` it prints the newest attempt's stdout and stderr files with a header; `--attempt N` reads that attempt, `--json` emits one machine record per attempt (paths and byte counts, no output), `--follow` tails new output |
| `why <id> [--json]` | Explains the job's live state from the current rows: the state, the blockers (waiting event, saturated caps, spent budget), the next step and the log pointers. `--json` emits the machine record |
| `health [--json]` | Emits one fixed summary object: daemon liveness, caps, per-state job counts, oldest queued age and slot usage. `--json` is the machine form (one JSON object); without it the same data prints as short lines |
| `send <owner> <message> [--kind K] [--dedupe K] [--at <when>] [--from F]` | Leaves a message for `job:<id>` or any other owner and prints its id. A duplicate `--dedupe` key exits 4. See [Messages](#messages) |
| `inbox [owner] [--peek] [--all] [--follow]` | Prints your own pending messages, or another owner's, as NDJSON and marks them delivered |
| `inbox --ack <id>` | Records that the recipient acted on a message |
| `lease acquire <key> [--cost N] [--wait DUR] [--owner ID]` | Acquires units of a weighted semaphore key, or waits in a first-in, first-out queue when the key is full. Prints the grant as JSON on stdout. Exit 3 on wait timeout, 4 when cancelled or ungrantable. No daemon needed |
| `lease release <grant-id>` | Releases a grant early; the next waiter is considered immediately |
| `lease refresh <grant-id>` | Extends a grant's TTL. Holders must refresh it, or it expires after `COORDINATE_LEASE_S` seconds |
| `lease cancel <wait-id>` | Cancels a queued wait |
| `lease list` / `lease waits` | Prints live leases or queued waits as NDJSON |
| `run [--wait DUR] [--key KEY] [--cost N] [--fail-fast] [--label TEXT] -- <cmd...>` | Runs a command under a tool lease. It chooses the key from the same table as the daemon, waits when that key is full, refreshes the lease during the run and releases it at exit. Commands that don't match the table run without a lease. Leased runs record `run_started`, `run_ended` and `run_refused` events. `SIGTERM` and `SIGHUP` are passed to the command |
| `forward --exec <command> [--once] [--since ID] [--kinds a,b] [--cursor FILE]` | Runs a command for each event |
| `tui` | Opens the interactive [triage screen](#the-triage-screen). It needs a terminal |

## Watching dispatched jobs

A job can keep running after the agent turn that enqueued it, so set up a way to hear when it finishes.

- **On the same machine**, use `forward --exec`. Test the command once first, because a failed `--exec` holds the cursor at that event.
- **On another machine**, run a local watchdog that checks `stats` or `status` over ssh. Event sinks can't send across environments.

The [agent skill](https://github.com/espetro/coordinate/blob/main/skills/coordinate/SKILL.md) has the full pattern.

## Upgrades and restarts

Install new versions with mise, brew or `install.sh`. coordinate doesn't download its own updates.

A daemon running a compiled binary watches that file. Once a changed file is stable across two checks, the daemon records an `upgrade_detected` event, starts its replacement and exits. Set `COORDINATE_NO_AUTO_UPGRADE=1` to turn this off. `coordinate daemon restart` does the same handoff on demand. Both start the replacement before the old daemon exits.

Restarting or upgrading the daemon doesn't interrupt running jobs. Jobs run under the keeper, a small process the daemon starts on demand. It holds each job's process and output, so the new daemon finds the running jobs, takes over their leases and carries on. An ACP job continues the same turn.

- The keeper starts with the first job and exits after 120 seconds with no jobs. `COORDINATE_KEEPER_IDLE_S` changes the wait. Its files are in `runs/` next to the queue database.
- A daemon that is stopping extends the lease of its running jobs by ten minutes, so they stay alive while it is down. A restart that takes longer falls back to the rule below.
- If the keeper itself stops or crashes, the jobs it held lose their output. The new daemon then kills what's left of that attempt, and the job runs again if it has attempts left, or becomes `dead` otherwise. A job past its deadline becomes `timed_out`. Commands start again from the beginning. ACP jobs try to load their saved session, but may repeat a turn.
- `COORDINATE_NO_KEEPER=1` turns the keeper off, and the daemon then owns the jobs as before: a restart interrupts running jobs and applies the same rule. This is also the mode on Windows and the fallback when the keeper can't start.

A service manager doesn't take the keeper down with the daemon. The generated systemd unit uses `KillMode=process` and the launchd plist sets `AbandonProcessGroup`. After a binary change, a daemon run by a service manager exits with status 75 and the manager starts the new one. Reinstall the service with `service install --force` to get these settings in an existing unit.

## Run as a service

`coordinate service install` sets up a user service that runs `coordinate daemon`.

| System | Service | Loaded with |
| --- | --- | --- |
| Linux | systemd user unit at `~/.config/systemd/user/coordinate.service` | `systemctl --user enable --now` |
| macOS | launchd plist at `~/Library/LaunchAgents/sh.coordinate.daemon.plist` | `launchctl bootstrap gui/$UID` |

On Windows, run `coordinate daemon` yourself or from a scheduled task.

The service file stores the binary's absolute path, `COORDINATE_MACHINE`, `COORDINATE_CAP`, `PATH` and, if set, `COORDINATE_DB`. Later changes to your shell's `PATH` don't affect it. Running the install again does nothing if the file is identical. If it differs, pass `--force` to overwrite it.

## Job output capture

The daemon captures every cmd attempt's stdout and stderr into files under the coordinate state directory, next to the queue DB: `logs/<job>-<attempt>.stdout.log` and `logs/<job>-<attempt>.stderr.log`. The `job_logs` table links each job and attempt to those files. An ACP job's stdout file holds the agent's reply and one line per tool call; the protocol stream itself isn't saved.

```sh
coordinate logs 7                  # the newest attempt's output
coordinate logs 7 --attempt 2      # a specific attempt
coordinate logs 7 --json | jq -c '[.attempt,.stdout_bytes,.stderr_bytes]'
coordinate why 7                   # state, blockers, next step, log pointers
```

If the state directory isn't writable, the job still runs and its output goes to the daemon's own streams. Use `rg` to search these files. `--search` on jobs and events only searches metadata.

## Machine output

`coordinate jobs --json` prints one v1 record per line, ready for `jq` or `while read`. The payload is an object, and timestamps are epoch seconds. For every field and filter, see [Machine output schema](machine-schema.md). Without `--json` the same query renders as a human table (id, state, age, attempts, priority, waiting-on, truncated command). The table layout can change, so use `--json` in scripts.

```sh
coordinate jobs --json --status queued,running --sort priority --limit 20 | jq -c '[.id,.status,.payload.cmd]'
coordinate jobs --watch       # repaint the human table every second; Ctrl-C exits
```

## The triage screen

`coordinate tui` shows the same table and job details as `coordinate jobs`. Its actions use the same queue operations as the CLI and record the same events. It's keyboard only and fails with `tui: stdout is not a terminal; use coordinate jobs (or jobs --json) instead` when stdout isn't a terminal.

| Key | Action |
| --- | --- |
| arrows or Ctrl-N / Ctrl-P | Move the selection |
| `/` | Filter jobs by metadata substring (the same search as `jobs --search`) |
| `s` | Cycle the sort (id, created, priority, status, runtime) |
| `f` | Cycle the state filter (all, queued, running, waiting, failed, dead, done, timed_out) |
| enter | Toggle the details pane: decoded metadata, the computed `why`, recent events and the end of the newest stdout |
| `r` | Refresh |
| `x` | Cancel the selected job, after a y/n confirmation |
| `R` | Retry (requeue) the selected failed or dead job, after a y/n confirmation |
| `e` | Prompt for an event name and release it (the same as `coordinate release EVENT`) |
| `q` or Ctrl-C | Quit |

The screen updates about once a second. For scripts, use `jobs --json` and `events`.

## TUI hooks

Hooks let you run your own commands from the triage screen. Assign one to any unused key under `[tui]` in `config.toml`. Pressing that key runs the named command with the selected job's v1 JSON on stdin. Inside the command string, `{id}`, `{cwd}`, `{repo}` and `{status}` are substituted with the shell-quoted job fields.

```toml
[tui]
w = "codex open {id} --cwd {cwd}"
```

The hook can use the terminal and has 30 seconds to finish. The status line shows its exit code and the first 400 characters of stderr. Like `forward --exec` commands, hooks run in their own process.

## Tool and resource leases

A lease limits how many heavy tools run at once. Set the unit limit for each key under `[slots]` in `config.toml`. For example, `"tool:vitest:*" = 4` covers every project. Each grant uses `--cost` units. Jobs and interactive sessions share the same limits. The [design notes](https://github.com/espetro/coordinate/blob/main/.agents/docs/surfaces-design.md) explain how leases relate to `--slot`.

```
coordinate lease acquire tool:vitest:myproject --cost 2 --wait 60s
```

`lease acquire` checks the database itself, so it works without a daemon. A running daemon also grants waiting leases in the background.

When a key is full, requests wait in order. The wait is saved in the database and ends when the lease is granted, `--wait` runs out, someone runs `lease cancel` or the owner exits.

By default, the owner is the process that called the CLI. Keep that shell or wrapper running while the tool runs, or pass `--owner`. When an owner exits, coordinate releases its leases and cancels its waits. A lease that isn't refreshed also expires.

## enqueue options

| Option | Meaning |
| --- | --- |
| `--shell` | The command is one quoted string run through the shell |
| `--cwd <dir>` | Working directory for the job |
| `--repo <key>` | Group jobs that must not run together. Defaults to the working directory; an empty `--repo ""` skips the repo key |
| `--priority <n>` | Higher numbers run first. Default 0 |
| `--max-attempts <n>` | How many times a job may be started. Default 3 |
| `--max-runtime <duration>` | A deadline such as `90s`, `15m` or `2h` |
| `--run-at <when>` | Earliest start: a delay such as `30s`, `15m`, `2h`, or an absolute ISO timestamp such as `2026-11-23T18:00:00Z`. The job stays `queued` until then |
| `--wait-on <event>` | Park the job immediately until `release <event>`. Finishing a job releases only its `tool:` slot waiters, so a `--wait-on` job needs an explicit release |
| `--acp <agent>` | Enqueue an ACP job for this agent instead of a command (needs `--cwd` and `--prompt`) |
| `--prompt <text>` | Prompt text for `--acp` jobs |
| `--permission <allow\|reject>` | How an ACP job answers the agent's tool requests. Defaults to `[acp] permission` in `config.toml`, then `reject` |
| `--registry <file>` | Use exactly the agents in this JSON file instead of the built-in and user agent lists |
| `--follow` | Wait for the job as `wait` does: its output is printed, the id goes to stderr and the exit code is 0 only when the job is `done` |

## Setup

`coordinate setup` with no flags changes nothing. It prints a `ready` or `todo` line for the daemon, the service, the agents `--acp` can start, the guard hook, the T3 seats and retention, followed by the commands to run next.

```sh
coordinate setup                       # report only
coordinate setup --all --dry-run       # preview every change
coordinate setup --guard --guard-mode warn
coordinate setup --all
```

| Flag | Changes |
| --- | --- |
| `--guard` | Runs `coordinate-guard-install`, which adds the [guard hook](agents.md#add-the-guard) to the Claude Code and Devin configs it finds |
| `--seats` | Runs `coordinate-seat-install`, which gives T3 Code sessions a [seat](agents.md#give-t3-code-sessions-a-seat). Skipped when there are no T3 settings |
| `--service` | Installs the user service. Skipped on Windows, when the service file exists or when a daemon is already running |
| `--all` | All three |

`--json` prints one [setup report](machine-schema.md#setup-report) on stdout and sends installer output to stderr. It can't install the service. The installers are the helper scripts that `install.sh` puts next to the binary, and they need `python3`. `setup` exits 1 when an installer fails or a config file can't be read.

## Metrics

`coordinate metrics` answers how much work went through coordinate: jobs by outcome, run and wait times, seats, leased tool runs, ACP sessions and permission answers, messages, drift reports and the busiest repo keys. Human output leaves out empty sections.

```sh
coordinate metrics
coordinate metrics --since 24h
coordinate metrics --since all --json | jq '.jobs.success_rate'
```

The numbers come from the local database. Nothing is sent anywhere. History reaches back only as far as [retention](#retention) keeps it, and the report states where it starts. For individual records use `jobs`, `events`, `logs` and `audit`.

## Retention

Finished jobs (`done`, `failed`, `dead` and `timed_out`) are deleted with their events, log files and messages once nothing has happened to them for 30 days. Old events, dead messages, finished waits and spawn audit rows go too. Queued, running and parked jobs are never deleted. The newest job and the newest event are kept, so ids don't repeat and event cursors stay valid.

```toml
[retention]
ttl = "30d"   # or "off" to keep everything
```

The daemon runs a pass every hour, the first one an hour after it starts, and records a `pruned` event when it deletes something. To prune by hand:

```sh
coordinate prune --dry-run             # exact counts, deletes nothing
coordinate prune --older-than 7d --vacuum
```

`--vacuum` also returns the freed space in the database file to the system. Deleted history can't be recovered, so copy what you want to keep or set `ttl = "off"` first.

## Messages

`send` stores a message for an owner. A job's owner id is `job:<id>`. Inside a job, `coordinate inbox` reads that job's messages; elsewhere it reads the messages of the calling process.

- Sending to a parked job queues it again. So does parking a job that already has an unread message, and a message sent with `--at` wakes its job when it falls due. Each message wakes a job once.
- When a job with pending messages starts, coordinate says so: the line goes to the prompt of an ACP job and to the stderr log of a command job.
- Reading another owner's messages is allowed and recorded as `inbox_read_foreign`. Use `--peek` to read without marking them delivered.
- A pending message whose owner doesn't exist is kept for 24 hours past its delivery time. Delivered messages are deleted after 7 days.

## Sessions, seats and drift

`audit` looks for running agent processes and shows whether each has a job or seat. It classifies the processes it recognizes by process group, parent processes and leases:

| Class | Meaning |
| --- | --- |
| `queued` | The process group belongs to a running queue job |
| `seated` | An ancestor holds a coordinate lease (the seat wrapper) |
| `parked` | The process group belongs to a parked job |
| `unseated-t3` | A T3 session with no seat: an ancestor is a T3 runtime process and no lease covers it |
| `ad-hoc` | No job, no seat, no T3 parent |

```
coordinate audit                # human table plus a summary line
coordinate audit --json         # one record per row, then a summary object
coordinate audit --drift-only   # only sessions without a job or seat
```

`unseated-t3` and `ad-hoc` count as drift. The audit only reports them. It doesn't stop processes or change leases.

With `[observability] mode = "full"` in `config.toml`, the daemon runs the audit once per lease period and records a `session_drift` event when the results change. The default, `queue-only`, leaves the audit off. To use full mode for one daemon run, set `COORDINATE_OBSERVABILITY=full`.

A seat is a lease on the machine's capacity (`machine:<name>`), which it shares with queued jobs:

```
coordinate run --key machine:laptop --cost 1 --fail-fast --label "t3:<thread>" -- devin acp
```

`--fail-fast` exits 4 with `{"error":"seat_unavailable"}` when the machine is full. The T3 provider wrapper, `scripts/coordinate-seat`, uses it so a session that can't get a seat fails straight away. `--label` records what the seat is for. `scripts/coordinate-seat-install` sets up the wrapper, keeps a `.coordinate.bak` copy of the T3 settings and writes a marker file in the state directory. `--uninstall` restores the original launch commands.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `COORDINATE_DB` | `$XDG_STATE_HOME/coordinate/queue.db` | Database file |
| `COORDINATE_CAP` | 3 (6 when `COORDINATE_MACHINE` is `vps`) | Jobs running at once on this machine |
| `COORDINATE_REPO_CAP` | 1 | Jobs running at once per repo key |
| `COORDINATE_MACHINE` | `laptop` | Name of this machine |
| `COORDINATE_LEASE_S` | 30 | Seconds before a silent job counts as dead |
| `COORDINATE_ACP_CMD` | (unset) | Runs this command line (split on spaces) for every `--acp` job, whatever agent it names. No agent list is read |
| `COORDINATE_OBSERVABILITY` | (unset) | Overrides `[observability] mode` in config.toml: `queue-only` or `full` |
| `COORDINATE_PRUNE_INTERVAL_S` | 3600 | Seconds between the daemon's retention passes |
| `COORDINATE_CLAUDE_SETTINGS` | `~/.claude/settings.json` | Claude Code config that `setup`, `doctor` and the guard installer use |
| `COORDINATE_DEVIN_CONFIG` | `$XDG_CONFIG_HOME/devin/config.json` | Devin config for the same |
| `COORDINATE_T3_SETTINGS` | `~/.t3/userdata/settings.json` | T3 Code settings for the seat checks and installer |
| `COORDINATE_SCRIPTS_DIR` | (unset) | Where `setup` looks for the helper scripts before the binary's directory and `PATH` |
| `COORDINATE_BIN` | `coordinate` on `PATH` | Binary the seat wrapper runs |
| `COORDINATE_GUARD` | `block` | `warn` makes the guard annotate a command instead of blocking it |

## ACP agent sessions

`enqueue --acp` queues one turn of a coding agent that speaks the Agent Client Protocol (JSON-RPC 2.0 as newline-delimited JSON).

```sh
coordinate acp list                  # which agents are installed
coordinate acp check devin           # handshake only, no prompt
coordinate enqueue --acp devin --cwd . --prompt "describe this repository" --follow
```

### Agents

| Name | Command |
| --- | --- |
| `claude` | `claude-agent-acp`, from the `@agentclientprotocol/claude-agent-acp` package |
| `codex` | `codex-acp`, from the `@agentclientprotocol/codex-acp` package |
| `cursor` | `cursor-agent acp` |
| `devin` | `devin acp` |
| `kimi` | `kimi acp` |
| `maki` | `maki acp` |
| `opencode` | `opencode acp` |

To add an agent or change a command, create `agents.json` next to `config.toml` (`~/.config/coordinate/agents.json` by default):

```json
{ "mine": { "command": "my-agent", "args": ["acp"] } }
```

The daemon looks up commands on its own `PATH`. A service keeps the `PATH` it was installed with.

### The turn

1. The daemon starts the agent in the job's directory and sends `initialize`.
2. It sends `session/new` on the first attempt, or `session/load` on later ones.
3. It sends one `session/prompt`, which can run for up to an hour, or less with `--max-runtime`.

The daemon saves the `sessionId` in the job payload as soon as it has one and records an `acp_session` event. If the daemon stops during a turn, the next attempt loads that session.

Nobody watches a queued session, so the daemon answers the agent's tool requests from the job's `--permission` setting. The default, `reject`, refuses them, and the job's outcome says how many were refused. Pass `--permission allow` only for work you'd let the agent do unattended. Each answer is recorded as a `permission` event.

The job becomes `done` when the turn ends with `stopReason: end_turn`, and `failed` otherwise. When time runs out, the daemon sends `session/cancel` before it kills the process.
