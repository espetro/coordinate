# Architecture

`coordinate` is a personal, local-first orchestration layer for AI coding-agent sessions. It runs on its own, and it is mostly used next to a control panel such as T3 Code or Orca. The name means to coordinate agents, and also a coordinate system: which device, which slot, which session. The CLI is `coordinate`, and `coordinate daemon` runs one daemon per device.

Rivet and Temporal are runtime frameworks that you build on. coordinate is a tool you run, aimed at agent orchestration. Its modules have plain interfaces so that parts can be swapped, and it could also ship as a library if that turns out to be useful.

Status as of 2026-11-30 (v0.4.1). The code is TypeScript compiled with scriptc. The source is in `src/`, the tests are in `test/`, and `scripts/build-bin.sh` builds the binaries. The Python version is on the `legacy/python` branch, and `main` has no Python, `pyproject.toml` or `uv`. The plugin runner and `coordinate migrate` were retired on purpose (see `.agents/docs/parity-plan.md`): `forward --exec` is the way to hook events, and there are no legacy files to migrate. In this document (M) marks a measured number and (D) marks a design that is not built. Anything unmarked is built and tested. Numbers measured before the port came from the Python version and say so.

Reference material is in `.agents/docs/`. Requirements and assessments are in `orchestrator-framing.md`, the scoring rubric in `tool-search-rubric.md`, candidate tools in `candidates-survey.md`. Spike reports are the `*-spike.md` files plus `bench-v2.md`, `bench-ci.md` and `timecap.md`. Designs include `surfaces-design.md`, `seats-audit-design.md`, `mailbox-v2-design.md`, `readoption-design.md`, `toolcaps-design.md` and `fallback-design.md`, and research is under `research/`. `.agents/docs/README.md` is the full index. The earlier `fleet` deployment architecture is `archive/fleet-architecture-2026-11-20.md`.

## Requirements in one screen

- No external long-running process (no Postgres, Redis, Kafka). The whole stack stays under 200 to 300MB of memory, and storage is bounded by TTL. Finished jobs, their events and logs, dead mail and finished waits are deleted after `[retention] ttl` (30 days by default, `off` disables it); expired leases and entities and delivered mail have shorter limits.
- The store survives kill -9 and reboot.
- Agents keep working when the orchestrator stops: availability over consistency.
- Soft concurrency caps per device (for example 12 total split 3+5+5). Surplus is queued, parked or rate limited, never dropped.
- One orchestrator per device, local-first; one hub (kinosmac) hands out placement and cap allowances, and spokes keep running without it.
- Durable execution: a session resumes on the same or a different harness; waiting sessions are parked with no process.
- Awaits, locks, rate limits and time caps are tracked and visible.
- Single-responsibility modules behind interfaces, using maintained OSS where it beats our own code on the rubric.

## Modules

The diagram shows the intended design. The table says which parts exist.

```mermaid
flowchart TB
  CP[Control panel<br/>T3 Code, Orca, CLI] --> SCH
  CON[Connector<br/>T3 links over Tailscale] <--> SCH
  SCH[Scheduler<br/>queue, caps, priority, park and wake, time caps] <--> ST[(Session store<br/>SQLite, TTL)]
  SCH --> CO[Coordination<br/>leases, tool slots, awaits, rate limits]
  SCH --> WS[Workspace<br/>T3 worktree, cwd, git worktree]
  SCH --> DI[Dispatcher<br/>ACP host, tmux fallback]
  DI --> AG[[Agent harness<br/>claude, codex, maki, opencode...]]
  AG -. read-only: coordinate status --self .-> SCH
  SCH --> OB[Observability<br/>events table, alerts, ntfy]
  OB --> TE[Telemetry<br/>anonymous, opt-out]
  CTX[Context<br/>append-only notes, git] --- AG
  IMP[Improver<br/>propose, evaluate, promote, revert] -. config and prompts .-> SCH
```

| Module | Responsibility | State | Interface |
|---|---|---|---|
| Scheduler | Queue, soft caps, global priority, park and wake, per-job time caps | built (SQLite), timecaps built | `enqueue`, `admit`, `park`, `wake`, `stats` |
| Session store | Durable job and session records, TTL and GC | built (SQLite, WAL); retention in `src/retention.ts` (`prune`, hourly in the daemon) | `put`, `get`, `park`, `wake`, `expire` |
| Coordination | Machine, repo and tool slot leases, awaits, rate limits | built (leases, tool slots, `run`, seats, `wait-on`/`release`, the `send`/`inbox` mailbox, `agent register`); rate limits (D) | `acquire`, `release`, `await`, `signal` |
| Dispatcher | Start, prompt, cancel, resume a session on a harness | shell jobs built; ACP agent-session lane built (`src/acp.ts`: the daemon speaks the protocol itself over the agent's stdio, no `fleet-acp` wrapper; `src/agents.ts` holds the agent list; permission requests are answered from the job's policy, reject by default); tmux fallback (D) | `start`, `prompt`, `cancel`, `load`, `export_context` |
| Workspace | Give a job a working directory and release it | (D) T3 default, pass-through standalone | `prepare`, `release`, `describe` |
| Connector | Reach other devices, publish device state, delegate | T3 linked environments | `connect`, `publish_state`, `delegate`, `read_remote` |
| Observability | Events, alerts, `why`, `health`, per-job output capture, notifications | events table, `why`/`health`/`logs`/`tui`, `metrics` (`src/metrics.ts`), adoption checks in `setup` and `doctor` (`src/adoption.ts`), `audit` and `session_drift` events built; alerts (D) `research/observability.md` | `emit`, `query`, `alert` |
| Telemetry | Pseudonymous usage insights for the author, PostHog EU | (D) `research/telemetry.md` | `record`, `flush`, `status` |
| Context | Shared notes and handoffs across harnesses and devices | git, T3 threads; (D) beads-style append-only files | `append`, `read`, `handoff` |
| Improver | Tune config, prompts and plugins against the bench | (D) `research/self-improving-stack.md` | `propose`, `evaluate`, `promote`, `revert` |
| Control panel | Human view and control | T3 Code, Orca, the CLI | consumes the modules above |

The human side of the CLI includes `coordinate tui` (2026-11-26): a single-screen, keyboard-only triage view over the shared read model (`src/tui.ts`). It renders with the same table code as `coordinate jobs`, explains with the same `why` computation and mutates through the same queue operations as the CLI verbs, so its events are identical to the CLI's. Hooks are external commands from `[tui]` in config.toml with the selected job JSON on stdin and `{id}`, `{cwd}`, `{repo}`, `{status}` substitutions; there is no plugin loader. Without a TTY on stdout it fails with a clear message rather than emitting escapes into a pipe (M, verified against the static binary in a pty).

Worktrees are not ours to enforce, because T3 and Orca already create them. Repo leases key on the repository and not on the worktree path. `project_key` resolves a worktree's `.git` file through its gitdir and commondir (or `git rev-parse --git-common-dir` with a 2s timeout), so every worktree of one repo shares the repo key.

## Files on disk

XDG locations on Linux and macOS alike (the convention CLI tools such as uv and gh follow on macOS too, rather than `~/Library`), resolved in one module and overridable by the `XDG_*` variables:

| What | Path |
|---|---|
| Config | `~/.config/coordinate/config.toml` |
| Queue, leases, mailbox, events; telemetry outbox (D) | `~/.local/state/coordinate/queue.db` |
| Logs | `~/.local/state/coordinate/logs/` (`<job>-<attempt>.stdout.log`, `<job>-<attempt>.stderr.log`) |
| Runtime (pid files, locks, sockets) | `$XDG_RUNTIME_DIR/coordinate/`, else `~/.local/state/coordinate/run/` |

The queue is state, not data or cache. It matters across restarts and it is not a user document. The retention TTL bounds its size (see the requirements above). The Python version also read the legacy `~/.fleet/` files when the new ones were missing and copied them with `coordinate migrate`. The TypeScript version does not, on purpose.

## Telemetry

Planned, not built. Nothing in the TypeScript code sends any data today. The design is on by default and pseudonymous, sent to PostHog EU (`https://eu.i.posthog.com`). The README will say so up front, a one-time notice appears on the first interactive run and at `coordinate service install`, and nothing is sent before that notice has been shown. `coordinate telemetry off` writes the config switch, and `DO_NOT_TRACK=1` is honored too. CI and tests never send. Only the daemon sends, from an outbox table: a daily summary and a few lifecycle and error events. It never sends prompts, outputs, paths, repo or branch names, hostnames, usernames, environment values, commands or error messages. Design: `.agents/docs/research/telemetry.md`. This must ship, with the README notice, before a release that includes it.

## Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue
  [*] --> waiting: enqueue --wait-on
  queued --> running: claim (caps admit, deadline_at set)
  queued --> waiting: wait-on
  running --> waiting: wait-on
  waiting --> queued: release, or due mail for the job
  queued --> timed_out: budget already spent at claim
  running --> done: exit 0
  running --> failed: exit != 0 or spawn failure
  running --> queued: lease expired, attempts left
  running --> dead: lease expired, no attempts left
  running --> timed_out: runtime budget spent
  queued --> failed: cancel
  running --> failed: cancel
  waiting --> failed: cancel
  failed --> queued: dead retry
  dead --> queued: dead retry
  done --> [*]
  failed --> [*]
  dead --> [*]
  timed_out --> [*]
```

A job that exits non-zero stays `failed` until `dead retry` requeues it. Only an expired lease is retried automatically.

The `jobs` row carries everything needed after a kill -9: `status`, `priority`, `run_at`, `lease_owner`, `lease_expires_at`, `waiting_on`, `attempts`, `max_attempts`, `max_runtime_s`, `runtime_used_s`, `deadline_at`, `claim_at`, `outcome`, `pgid`, `pidfile`, and the payload (including the durable ACP session id). The `leases` table holds weighted grants (machine, repo, `tool:<class>`) for jobs and external sessions; `concurrency_slots` is the older job-only table, kept for schema compatibility. Parked time does not consume a job's runtime budget.

Each cmd attempt's stdout and stderr are captured into files under the state directory (`logs/<job>-<attempt>.stdout.log` and `logs/<job>-<attempt>.stderr.log`), and the `job_logs` table links job, attempt and the two paths. The daemon hands the descriptors to the child, so nothing is buffered in the daemon. For an ACP job the protocol runs over a pipe, and the daemon writes the agent's reply and tool calls to the stdout log. Events carry the paths as pointers, never the output. `coordinate logs ID` reads the files, `coordinate why ID` explains the job's live state from the current rows, and `coordinate health --json` emits one fixed summary object.

A `settings` table (`key TEXT PRIMARY KEY, value TEXT NOT NULL`) holds the runtime-adjustable knobs. The machine and repo caps live there, written by `coordinate cap set` and read at claim time, so a cap change takes effect on the daemon's next claim with no daemon restart. Precedence at claim time is the stored setting, then `COORDINATE_CAP` / `COORDINATE_REPO_CAP`, then the built-in default.

Jobs are claimed in `priority DESC, run_at, id` order: higher priority first, then the older job inside a priority class, and `run_at` holds a job back until its scheduled time. Without aging, a steady stream of high-priority jobs can starve the low ones; `[scheduler] aging = "linear"` in `config.toml` (off by default) boosts a waiting job by up to `aging_ceiling`, one per `aging_period` of age, evaluated in the claim query itself. A job whose repo key or tool slot is saturated is skipped rather than blocking the queue, so the next eligible job in priority order runs.

## Durability model

These results come from the Python version (`legacy/python`) and have not been re-measured on the TypeScript binary yet.

- Daemon kill -9 (M, `state-loss`): no job is lost and no lease leaks, parked jobs keep `waiting_on`, and the ACP session id survives. Every running job with attempts left runs again, a job with none left becomes `dead`, and a session that was mid-turn repeats one turn (at-least-once). The restarted daemon still enforces the time cap (M, 4.3s after the kill with a 3s cap).
- Daemon stop (SIGTERM or SIGINT): the daemon stops claiming, closes the database and exits cleanly; running agents keep working (their child handles are detached and unref'd, so exit is not blocked). Jobs run under the keeper (`src/keeper.ts`), one small process that owns every running job's process and pipes, so a daemon stop, crash or upgrade does not end them. The daemon and the keeper share a run directory per attempt (`<state dir>/runs/<job>-<attempt>/`, see `src/runs.ts`): `spawn.json`, `started.json`, `in.ndjson`, `out.ndjson` and `exit.json`. A restarted daemon adopts the runs of its own host before its first reap: it takes over the lease, replays the journal into a fresh ACP client and waits for the same turn. A stopping daemon extends the lease of keeper-held jobs by 10 minutes so nothing reaps them while it is down. The keeper itself exits after 120 s with no jobs (`COORDINATE_KEEPER_IDLE_S`). `COORDINATE_NO_KEEPER=1`, Windows, or a keeper that cannot start select the direct lane: the daemon owns the children, and a restart reaps and requeues as before. If the keeper dies, its jobs lose their pipes and take the reap and requeue path. Not built: a restart still charges an attempt when the keeper is lost, and a host process per job is a fallback to assess later (see `research/2026-12-01-durable-restarts.md`).
- Reboot: no process survives. Sessions resume through ACP `session/load` with one continuation turn.
- Daemon singleton (TS): the daemon is a singleton per DB. A single row (`daemon`, id=1) holds pid + heartbeat_ts; the daemon refreshes the heartbeat every loop tick, and a start claims the row atomically in SQLite (no flock/pgrep). A fresh heartbeat refuses a second start with `daemon already running (pid N)` on stderr and exit 1; a stale one (dead daemon, no cleanup) is claimable, with a short probe window so a SIGKILLed daemon whose heartbeat is not yet stale is taken over rather than blocking restarts.
- ACP session resume on the TypeScript port (M, `test/parity/acp.test.mjs`, stub agent, 2026-11-24): a `kill -9` of the daemon mid-turn plus a restart requeues the job (attempts 2), the second attempt `session/load`s the persisted session id, the same session id ends in the payload, and the turn counter confirms exactly one completed turn. This is the direct lane (`COORDINATE_NO_KEEPER=1`): at-least-once resume through requeue+reap. With the keeper, `test_acp_kill9_daemon_is_adopted_same_turn` shows the same kill ending with one attempt and the same turn (M, stub agent).

## Agent contract

At spawn the daemon sets `COORDINATE_JOB_ID`, `COORDINATE_MACHINE`, `COORDINATE_DB`, `COORDINATE_DEADLINE_AT`, `COORDINATE_ATTEMPT` and `COORDINATE_MAX_ATTEMPTS`, and the old `FLEET_*` spellings where they exist. Attempt numbers let a job detect replay (D17 at-least-once) and stay idempotent. An agent can read its own row with `coordinate status --self` and the queue with `coordinate stats`, and both are read-only. (D) The CLI should refuse commands that change the queue when the job id variable is set, unless the job has an explicit fan-out allowance.

## Measured footprint (VPS, Linux x86_64, 6 cores)

TypeScript binary against the Python version, same host, scriptc 0.4.16 (M, `.agents/docs/ts-port-spike.md`):

| Metric | Python | TypeScript |
|---|---|---|
| Enqueue through the CLI, median | 112.3ms | 4.9ms |
| Throughput, 60 trivial jobs at cap 6 | 7.7 jobs/s | 69 jobs/s |
| Daemon idle RSS | 57.4MB | 5.9MB |
| CLI startup | 128ms | 7ms |
| Binary size | n/a | 3.9MB (gnu), 4.9MB (musl) |

Parked sessions and wake time were measured on the Python daemon only (M): 10,000 parked sessions added under 1MB of RSS and took 250 to 350 bytes each in the table pages, and an event woke a parked session in p50 115ms and p99 167ms at 10,000 parked (`.agents/docs/park-wake.md`). The same alternatives on the same host: Restate 532MB idle, Rivet 128MB idle and 1,489MB at 10,000 parked actors, DBOS 82MB. Full table: `.agents/docs/orchestrator-framing.md`, assessment 9.

## Bench and CI

`.github/workflows/ci.yml` runs the tests, oxlint and the type check on every push to `main` and on every pull request. `bench/bench.ts` is the TypeScript port of the Python bench harness (`bench/README.md`). CI does not run it and the comparison gate is not ported, so there is no automated performance gate. `benchmarks/legacy-python/thresholds.toml` and the Python result files stay as cited historical measurements.

## Prototype plan

`.agents/docs/python-retirement.md` is the historical inventory from before the port finished.

- P1, runnable and installable: done. The CLI and daemon, the `COORDINATE_*` variables (with `FLEET_*` as a fallback), the `project_key` worktree fix, the release workflow, `install.sh` and `coordinate service install|uninstall|status` (systemd and launchd, not Windows) are in. `coordinate migrate` and the plugin runner were dropped.
- P2, visibility and wakeups: partly done. Built: the events table, `events`, `why`, `health`, `logs`, `tui`, and the entity mailbox (`send`, `inbox`, an agent registry, dedupe keys, future `deliver_at` alarms, a 24 hour pending TTL before dead letters, waking a parked job whether the mail came before or after it parked, acknowledgements, a note to a starting job that mail is waiting, and an event for foreign inbox reads, which stay allowed because the boundary is cooperative; see `.agents/docs/mailbox-v2-design.md`). `metrics`, `wait`, `enqueue --follow`, `setup` and retention are also in. (D) Alerts from the daemon (today `forward --exec`, as in `examples/ntfy-forward.sh`), telemetry with a first-run notice, and waits with a timeout and any-of.
- P3, re-adoption: the single-instance daemon row is built. The keeper and adoption are built (`src/keeper.ts`, `src/acp-run.ts`). (D) Safe kills by pidfd and start time, and the `orchestrator-kill` bench scenario against the keeper.
- P4, multi-device (D): hub allowances, presence levels, a Workspace interface over T3.

Decisions are logged in `_own/.agents/decisions.md` (outside this repo) and summarized in `orchestrator-framing.md`.
