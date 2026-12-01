# Durable restarts: how others keep work alive while the control plane changes

Status: research, nothing built. Written 2026-12-01 for the question "how do we ship a resilient toolkit where daemon restarts and upgrades never interrupt running work".

Evidence grades: (P) primary source read this session, (S) secondary summary or search snippet, (M) measured on this host, (C) claim or inference. Host for measurements: MacBook Air Mac16,12, macOS 27.2.1 arm64, 2026-12-01.

## The principle

Durable execution means the work, not only the queue, survives restarts of the thing that coordinates it. Today coordinate keeps the queue durable and redoes interrupted work. The daemon owns the agent's stdin and stdout pipes (ACP is stdio only), so stopping the daemon ends the work in flight. See [readoption-design.md](../readoption-design.md) for the earlier design and the measured behaviour in ARCHITECTURE.md.

Every system below solves this the same way: split by rate of change. The part that owns the live work is small and changes rarely. The part that decides things is bigger and changes often. They talk over a versioned contract, and the deciding part can be replaced at any time.

## Prior art

| System | What owns the live work | How the control plane is replaced | Grade |
|---|---|---|---|
| containerd shims, conmon | One small monitor per container. conmon double-forks, holds the container's standard streams, serves an attach socket, writes logs, records exit time and code | The manager can die. Running containers continue and the manager reattaches. conmon states it is "designed to have a low memory footprint", "the smallest daemon a container can have" | (P) conmon README, (S) containerd shim articles |
| Docker live restore | The same shim pattern | Containers keep running while the daemon is down or upgraded | (P) docs.docker.com/engine/daemon/live-restore |
| nginx | Worker processes plus listen sockets | USR2 starts a new master with the new binary while the old master and its workers keep serving. WINCH drains the old workers. If the new binary is bad, HUP to the old master and QUIT to the new one rolls back | (P) nginx.org/en/docs/control |
| systemd | Whatever the unit starts | `FileDescriptorStoreMax=` lets a service hand sockets and other descriptors to the manager so it "can restart after an explicit request or a crash without losing state". Socket activation keeps accepting connections while the service restarts. `KillMode=control-group` is the default and kills the whole unit, so a daemon that spawns jobs inside its own unit loses them | (P) systemd.service, systemd.socket, systemd.kill |
| Temporal | Workflow history in the server, workers are stateless | Worker Versioning: pinned workflows finish on the old worker version, new ones go to the new version, sleeping workflows can move. Breaking code changes need a pinned deploy or patching | (S) Temporal docs and blog snippets |
| Orleans | Grain state in storage, activations are disposable | No supervision trees. A failed activation is recreated on its next call. Reminder definitions are stored, but a tick missed while the cluster was down is dropped and only the next one fires | (P) Microsoft Orleans reminders page, (S) Orleans paper |
| Akka | Event-sourced journal, actors recover by replaying it | Supervision plus persistence. Akka's own comparison says supervision gives "resilience beyond recovery from node failure" | (S) akka-meta ComparisonWithOrleans |
| Dapr actors | Reminders persisted in the scheduler service | Reminders fire "across actor deactivations and failovers" | (P) docs.dapr.io actors timers and reminders |
| Restate | Journaled invocations and per-key state, one durable queue per virtual object | Server delivers messages, handlers are replaceable, calls "won't execute twice" | (P) docs.restate.dev key concepts |

What transfers to coordinate:
- Only the shim pattern keeps a live stdio process alive. Temporal, Restate and Orleans survive restarts by journaling and replaying code that is deterministic or idempotent. An agent turn is neither, so replay repeats side effects and cost. For agents the pattern to copy is conmon and containerd, not Temporal.
- nginx shows the upgrade protocol worth copying: start the new controller, let both run, drain the old one, keep a rollback.
- systemd shows what to keep out of the supervisor's reach: jobs must not live in the daemon's own cgroup, or a service stop kills them.

## Stable contract so restarts are rarer

The user's idea is to run a small stable service with a frozen contract, so the evolving toolkit can be updated without touching it. The proven shape:

1. A host process per job, built to change almost never. It owns the agent or command, its pipes, its process group and the journal of what happened.
2. The daemon, which changes often. It claims jobs, starts hosts, and adopts running hosts after any restart.
3. A versioned contract between them. containerd calls this the shim API. Ours would be the host journal format plus a small handshake. Rules: additive changes only inside a major version, the daemon supports the previous major, and the host reports its version so the daemon never guesses.

Release implication: ship the host as its own artifact with its own version, installed next to the daemon. A daemon upgrade does not replace running hosts, new jobs get the new host, and old hosts run to completion. This is how containerd and runc stay upgradeable with workloads running (S).

## Resource cost of a process per job

Measured here (M):

| Candidate | Resident memory | Notes |
|---|---|---|
| Tiny C relay holding stdin and stdout with poll, no journal | 1.6 MiB | Lower bound for the pattern, 1,664 KiB |
| coordinate daemon, one ACP job running | 17.0 MiB | 17,424 KiB, measured earlier. Same binary run in a host mode is bounded by this |
| Node idle process | 48.7 MiB | 49,888 KiB, shown only for contrast. Not an option |

Derived (C): 1,000 running hosts cost about 1.6 GB with a small relay or about 17 GB with the full binary. A single machine runs far fewer agents than that. The agent process itself is the dominant cost (not measured here), so a host under about 2 MiB is under 1 percent of a typical agent.

Ways to cut it further, cheapest first:
1. Keep the host dumb: no database connection, no config parsing, no scheduler. It relays bytes, appends to an append-only journal file, and writes the exit record. This is what makes conmon small.
2. One host per job only while the job runs. Idle sessions need no host.
3. Share one host across the jobs of one agent type only if per-job isolation is not needed. This saves memory but gives one crash a larger blast radius, so prefer per-job.
4. Do not give hosts an event loop runtime. Use blocking reads on a few descriptors.

Open question for a spike: can scriptc produce a host under a few MiB, or does the host need to be a separate tiny program? Measure a scriptc hello-world and a poll-loop relay before choosing.

## What the mailbox and state machines should take from durable actors

The mailbox is already a durable per-owner queue in SQLite, which is the Restate virtual object queue and the Temporal signal queue in miniature. The job lifecycle is a state machine with an event table as its journal.

Gaps and lessons:
1. Persist definitions, bound the rest. Orleans stores the reminder definition and drops missed ticks. Coordinate's 24 hour grace for absent recipients is the same idea and is right. Say so in the docs.
2. Delivery is at least once with an acknowledgement (built as `acked_at`). Exactly once needs an idempotency key per message. Add one before claiming more.
3. Fence the activation. Restate, Temporal and Orleans all guarantee one live activation per key. Coordinate relies on leases. A run token on the job, checked on every write by a host, removes the window where an old and a new runner both think they own a job (already in the readoption design).
4. Interrupted is not failed. Temporal does not charge an activity for a worker restart. Coordinate charges an attempt, so three restarts kill a long job. Add an interruption counter separate from attempts.
5. Do not replay the same prompt. After a restart the ACP path resumes the session and sends the original prompt again (C, from reading src/acp.ts). A resume prompt that says what was interrupted is closer to what durable-execution systems do with non-deterministic steps.
6. Keep the journal the source of truth. Akka and Restate rebuild state from it. The events table plus the host journal should be enough to rebuild a job after any single component dies.

## Proposed order

1. Spike: measure a scriptc host and a C relay, and fix the journal and handshake format. Output: a numbers table and a protocol note.
2. Fix the service handoff (Linux first, reproduce before fixing) and take jobs out of the daemon's cgroup or process tree.
3. Interruptions do not charge attempts. A stopping daemon drains instead of exiting.
4. Build the host, with adoption in the daemon before the first reap. Bench scenarios from the readoption design.
5. Ship the host as its own versioned artifact. Only then describe hot upgrades in the docs.

## Sources

- https://github.com/containers/conmon
- https://docs.docker.com/engine/daemon/live-restore/
- https://nginx.org/en/docs/control.html
- https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html
- https://www.freedesktop.org/software/systemd/man/latest/systemd.socket.html
- https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html
- https://learn.microsoft.com/en-us/dotnet/orleans/grains/timers-and-reminders
- https://docs.dapr.io/developing-applications/building-blocks/actors/actors-timers-reminders/
- https://docs.restate.dev/foundations/key-concepts
- https://doc.akka.io/libraries/akka-core/current/typed/persistence.html
- https://github.com/akka/akka-meta/blob/master/ComparisonWithOrleans.md
- https://docs.temporal.io (worker versioning)
