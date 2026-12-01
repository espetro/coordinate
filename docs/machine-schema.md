---
title: Machine output schema
description: The v1 JSON records that coordinate prints for scripts and agents.
image: https://coordinated.pages.dev/docs/assets/social.png
---

# Machine output schema

coordinate's machine output is newline-delimited JSON. This page is the published contract for the v1 records. Additive fields are allowed within v1; renames and type changes require a new version number.

The human table printed by `coordinate jobs` without `--json` is **not the machine contract**. Its columns, truncation and age formats can change without a new version. Scripts and agents must read `coordinate jobs --json`. Without an id, `coordinate status` still prints tab-separated rows for compatibility. Those rows are not the machine contract either.

## Rules

1. Collection queries (`coordinate jobs --json`) emit one JSON object per line.
2. Single-object queries (`coordinate status ID`) emit one JSON document.
3. Nested JSON is decoded once. A job's `payload` is an object in machine output.
4. stdout in machine mode contains data only. Warnings and progress go to stderr.
5. Timestamps are epoch seconds as numbers. Human output converts them to relative or ISO times.
6. Reading the SQLite database directly is unsupported.

## Job record (v1)

`coordinate jobs --json` emits one record per line with `v: 1`:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | number | Schema version, `1` |
| `id` | number | Job id |
| `kind` | string | `cmd` or `acp` |
| `status` | string | `queued`, `running`, `waiting`, `done`, `failed`, `dead` or `timed_out` |
| `payload` | object | The decoded job payload (`cmd`, `cwd`, `repo`, `slots`, `session`, plus `agent`, `prompt`, `registry` for ACP jobs). A row whose stored payload is not a JSON object surfaces as `{"_raw": "<text>"}` |
| `priority` | number | Higher claims first |
| `run_at` | number | Earliest start, epoch seconds |
| `lease_owner` | string or null | Daemon lease owner while running |
| `lease_expires_at` | number or null | Lease expiry, epoch seconds |
| `waiting_on` | string or null | Event id a parked job waits for |
| `attempts` | number | Starts so far |
| `max_attempts` | number | Starts allowed |
| `created_at` | number | Enqueue time, epoch seconds |
| `max_runtime_s` | number or null | Runtime budget in seconds |
| `runtime_used_s` | number | Budget already consumed |
| `runtime_remaining_s` | number or null | Derived: remaining budget |
| `deadline_at` | number or null | Current attempt's deadline, epoch seconds |
| `deadline_in_s` | number or null | Derived: seconds until the deadline |
| `claim_at` | number or null | Current attempt's claim time |
| `outcome` | string or null | Terminal outcome note |
| `pgid` | number or null | Process group of the running attempt |
| `pidfile` | string or null | Pidfile of the running attempt |

`coordinate status ID` prints the same fields without `v`, pretty-printed.

## Event record

`coordinate events` emits one record per line. This format is older than the versioning rule and is kept for compatibility: `{id, ts, job_id, kind, data}`, where `data` is the decoded kind-specific object:

| Kind | `data` fields |
| --- | --- |
| `enqueued` | `kind` (the job kind, `cmd` or `acp`) |
| `claimed` | `owner` (the daemon's lease owner string), `attempt` (the attempt number just started, 1-based) |
| `done`, `failed` | `status`; `outcome` when the exit carried one; `exit_code` when the attempt exited with a code; `logs` when the attempt was captured |
| `timed_out` | `outcome` (why the budget or deadline ended the job) |
| `cancelled` | `recorded_as` (always `"failed"`) |
| `dead`, `requeued` | `reason` (e.g. `"lease expired"`, `"dead retry"`), `attempt` when known |
| `parked` | `waiting_on` (the event id the job waits for) |
| `released` | `event` (the released event id) |
| `woken` | `message_id` (the message that queued the parked job again) |
| `acp_session` | `agent`, `session`, `resumed` |
| `permission` | `decision` (`allowed`, `rejected` or `cancelled`), `title` (the agent's tool call title, cut to 120 characters) |
| `message_sent` | `message_id`, `owner`, `kind`, `sender` |
| `message_acked` | `message_id`, `owner`, `by` |
| `message_dead` | `owner`, `count` |
| `inbox_read_foreign` | `owner`, `reader`, `consumed` |
| `run_started` | `grant_id`, `key`, `cost`, `label`, `cmd` (the program name without arguments) |
| `run_ended` | `grant_id`, `key`, `duration_s`, `exit_code` |
| `run_refused` | `key`, `cost`, `label`, `cmd`, `reason` (`ungrantable`, `full`, `timeout` or `cancelled`) |
| `pruned` | `counts` (the same counts `prune` prints) |

Events carry no raw prompts and no raw job output.

## Log record

The daemon captures each cmd attempt's stdout and stderr into files under the coordinate state directory and records the paths in the `job_logs` table (`job_id`, `attempt`, `stdout_path`, `stderr_path`, `created_at`). For an ACP job the stdout file holds the agent's reply and one line per tool call.

`coordinate logs ID --json` emits one record for each selected attempt. Without `--attempt` the newest attempt is selected; `--attempt N` selects that attempt:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | number | Schema version, `1` |
| `job_id` | number | Job id |
| `attempt` | number | Attempt number, 1-based |
| `stdout` | string or null | Path of the captured stdout file |
| `stderr` | string or null | Path of the captured stderr file |
| `stdout_bytes` | number | Size of the stdout file in bytes |
| `stderr_bytes` | number | Size of the stderr file in bytes |
| `created_at` | number | When the attempt started, epoch seconds |

The record contains paths and sizes without the output. A terminal event's `data.logs` points at the same two files.

## Why record

`coordinate why ID --json` emits one object that explains the job's current state from the live rows:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | number | Schema version, `1` |
| `id` | number | Job id |
| `status` | string | The job's current state |
| `attempts`, `max_attempts` | number | Starts so far and starts allowed |
| `state` | string | The readable state (`queued`, `scheduled`, `waiting`, `running`, `failed`, `dead`, `timed_out`, `done`) |
| `detail` | string | One line saying what holds the job |
| `blockers` | object array | `{reason, detail}` per blocker: `waiting_on`, `run_at`, `no_daemon`, `machine_cap`, `repo_cap`, `tool_slot`, `runtime_budget` |
| `next` | string or null | The next step, e.g. the release command |
| `logs` | object array | The captured attempts, in the log record's shape |

## Health record

`coordinate health --json` emits exactly one object with a fixed set of fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | number | Schema version, `1` |
| `ts` | number | When the summary was taken, epoch seconds |
| `machine` | string | The machine name the daemon recorded |
| `daemon` | object | `{running, pid, heartbeat_age_s}` |
| `machine_cap`, `repo_cap` | number | The effective caps |
| `running`, `queued`, `waiting`, `done`, `failed`, `dead`, `timed_out`, `total` | number | The job counts |
| `oldest_queued_age_s` | number or null | Age of the oldest queued job |
| `slots` | object array | `{key, cost, limit}` per held slot |

## Metrics record

`coordinate metrics --json` emits one object for the requested window:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | number | Schema version, `1` |
| `window_s` | number or null | Window length in seconds, null for `--since all` |
| `from`, `to` | number or null | Window bounds, epoch seconds |
| `history_from` | number or null | Oldest event still stored |
| `now` | object | `{daemon_pid, running, queued, waiting, machine_cap, machine_used, seats_active}` |
| `jobs` | object | `{enqueued, done, failed, timed_out, dead, cancelled, success_rate, requeued, parked, woken, by_kind}`. `success_rate` is between 0 and 1, or null when nothing finished |
| `run_time`, `queue_wait` | object | `{count, total_s, p50_s, p95_s}`; the percentiles are null without samples. `queue_wait` covers first starts |
| `seats` | object | `{started, refused, held_s}` for `run` grants on `machine:` keys |
| `tool_runs` | object | The same fields for `run` grants on other keys |
| `acp` | object | `{sessions, resumed, permissions_allowed, permissions_rejected, agents}` |
| `messages` | object | `{sent, acked, foreign_reads}` |
| `tools` | object array | `{name, count}` per tool class of the heavy-tool jobs the daemon started |
| `drift` | object | `{reports, latest_unseated}` from `session_drift` events |
| `repos` | object array | `{name, count}` for the five busiest repo keys |

`by_kind` and `agents` are `{name, count}` arrays.

## Setup report

`coordinate setup --json` emits `{v, daemon_pid, components, next}`. Each component is `{name, ok, ready, detail, fix}`: `ok` is false only when something is broken, `ready` says whether the piece is wired up and `fix` is a command or null. The names are `service`, `agents`, `guard`, `seats` and `retention`. `next` is an array of suggested commands.

## ACP records

`coordinate acp list --json` emits one `{v, name, command, args, source, installed, path}` per agent, where `source` is `builtin` or `file`. `coordinate acp check <agent>` emits one `{v, agent, ok, command, protocolVersion, loadSession, error}`.

## Prune record

`coordinate prune` emits one object: `{v, dry_run, older_than_s, jobs, events, log_files, messages, waits, spawn_audit}`. The last six are counts of what was deleted, or would be with `--dry-run`.

## Query semantics

`coordinate jobs` accepts:

| Flag | Meaning |
| --- | --- |
| `--status a,b` | Keep only these states |
| `--kind a,b` | Keep only these job kinds |
| `--search TEXT` | Case-insensitive substring over id, kind, status, command, cwd, repo key, waiting_on, outcome, agent and session |
| `--sort id\|created\|priority\|status\|runtime` | Sort key, default `id` |
| `--asc` / `--desc` | Sort direction, default `--desc` |
| `--limit N` | Return at most N records |
| `--json` | Emit the v1 NDJSON machine records; the default is the human table |
| `--watch` | Repaint the human table every second with plain ANSI cursor moves; not a scripting surface (combine with `--json` is refused) |

`coordinate events` accepts `--job ID`, `--kind a,b`, `--since ID` and `--search TEXT` in addition to `--follow`.

`coordinate logs` accepts `--attempt N`, `--json` and `--follow`. `coordinate why` accepts `--json`. `coordinate health` accepts `--json`, which is the machine form.

`--search` covers metadata only. To search job output, use `rg` on the log files. `coordinate logs ID --json` prints their paths.
