# Durable restarts: how others keep work alive while the control plane changes

Status: options B and A built the same day (one keeper plus the run journal, adoption on daemon start, service handoff fix). Option C (a host per job) is a fallback to assess later and is not built. Not built either: charging no attempt for a daemon-caused interruption and draining on stop (only a 10 minute lease extension exists). Written 2026-12-01 for the question "how do we ship a resilient toolkit where daemon restarts and upgrades never interrupt running work".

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

## Measured: the keeper (built)

Resident memory of the keeper holding N running shell jobs (`sleep 40`), compiled binary built from `feat/agent-workflow`, private temp database (M, 2026-12-01, MacBook Air Mac16,12, arm64, 24 GiB, macOS 27.2, load average about 6 to 7 from other work):

| Running jobs | Keeper RSS | Daemon RSS |
|---|---|---|
| 1 | 8,464 KiB | 17,408 KiB |
| 10 | 8,688 KiB | 17,760 KiB |
| 100 | 8,816 KiB | 18,032 KiB |

About 3.5 KiB per additional job for the keeper, so 100 jobs cost one 8.6 MiB process instead of 100 relays of 1.6 MiB or more. Shell jobs only: ACP jobs add one journal tail and one stdout pipe each, not measured at 100. Time to adopt after a daemon restart and the loss when the keeper itself is killed are covered by tests (`test_kill9_daemon_mid_job_is_adopted`, `test_acp_kill9_daemon_is_adopted_same_turn`) but not timed.

## Do we need a process per job? What actor runtimes teach

Actors are cheap because of three things, none of which is "a process per actor":
1. Many logical actors share one OS process. A newly spawned Erlang process is 327 words, 2,616 bytes (P, Erlang efficiency guide, OTP 27). Akka states "roughly 300 bytes per instance" (P, Akka docs). The runtime schedules them, so there is no per-actor kernel object.
2. Idle actors are evicted and their state is persisted. Rivet actors "sleep when idle, wake on the next request with state intact" and a background task does not keep one awake (P, rivet.dev lifecycle docs). Orleans and Dapr do the same with reminders.
3. Reactivation is on demand, so the cost of a thousand parked actors is rows in storage.

Coordinate already has 2 and 3: a parked job or a mailbox is a database row with zero running cost. The only heavy thing is the agent's own OS process, and no actor runtime keeps an OS child alive across a restart of its host process. Rivet's own rule shows the same limit: work that must finish has to be wrapped in `keepAwake`. So the real question is who holds the agent's pipes, and there are four answers:

| Option | Extra processes | Memory per running job | Survives daemon restart | Survives holder crash | Cost of an interruption |
|---|---|---|---|---|---|
| A. Journal only: the daemon (or a tool the job calls) writes checkpoints, a restart resumes from the last one | 0 | 0 | No, the agent dies with the daemon | n/a | The turn in flight is repeated (M, measured: one repeated turn) |
| B. One keeper process for all jobs, holding every pipe and journal, daemon talks to it over a socket | 1 | Kilobytes (a descriptor and a buffer, the actor argument) (C) | Yes | No, all jobs in flight lose their turn, then fall back to A | None on daemon restart |
| C. One host per job (conmon pattern) | N | 1.6 MiB with a tiny relay, up to 17 MiB with the full binary (M) | Yes | Only that job | None |
| D. Operating system units per job (systemd transient units, launchd jobs) | N, owned by the OS | Unit overhead, not measured | Yes | Only that job | None, but Linux and macOS differ |

A tool the jobs call to write to a journal (the question from review) is option A. It is the right base layer and costs nothing, but it cannot keep a live agent running, so a restart still repeats the turn in flight. It also needs the agent to cooperate, while a keeper or host works for any agent.

containerd moved the same way for the same reason: its shim v2 runs one shim per pod instead of one per container (C, from memory of the containerd docs, not re-read here). Fewer processes, same restart survival.

Recommendation, layered so each layer limits the failure of the next:
1. Always write the journal (A): session id, last completed turn, run token. This also covers a keeper crash and a reboot.
2. Add one stable keeper (B) that owns the pipes of all running jobs. It is the small, rarely changed component from the stable contract section, and it costs one process instead of N. Its blast radius is larger than a per-job host, so keep it tiny, supervised by the service manager, and restart it only on a contract change.
3. Use per-job hosts (C) only if a spike shows the keeper cannot be made stable enough, or when users need job isolation (for example separate users or cgroups).

The spike should compare A, B and C on three numbers: resident memory with 1, 10 and 100 running jobs, time to adopt after a daemon restart, and what is lost when the holder itself is killed.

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

1. Spike: compare journal only, one keeper for all jobs and one host per job (numbers listed in the actor section), and fix the journal and handshake format. Output: a numbers table and a protocol note.
2. Fix the service handoff (Linux first, reproduce before fixing) and take jobs out of the daemon's cgroup or process tree.
3. Interruptions do not charge attempts. A stopping daemon drains instead of exiting.
4. Build the host, with adoption in the daemon before the first reap. Bench scenarios from the readoption design.
5. Ship the host as its own versioned artifact. Only then describe hot upgrades in the docs.

## Measured: the service handoff on launchd

CI beta v0.5.0-beta.1 (darwin-arm64 asset, checksum verified), run as a throwaway launchd agent (label `sh.coordinate.betatest`, private database, plist with `AbandonProcessGroup` and `KeepAlive` on non-zero exit), macOS 27.2 arm64, 2026-12-01 (M):

1. A `sleep 300` job was running under the keeper.
2. Replacing the daemon's binary file: the daemon logged the change and exited with 75 (`last exit code = 75: EX_TEMPFAIL`), launchd started the new daemon (new pid, `runs = 2`), the keeper kept its pid, and the job stayed `running` on attempt 1 with a `run_adopted` event.
3. `launchctl bootout` of the agent: the keeper and the job survived. `bootstrap` again: the new daemon adopted the job a second time, attempt still 1.

Not covered: Linux systemd (`KillMode=process`, `Restart=on-failure` with exit 75) has no test beyond the generated unit text. The live installation (`sh.coordinate.daemon`) was not touched.

## Verifying interruption accounting later

Not shipped: charging no attempt for a daemon-caused interruption, and a draining stop. The model is built so the change is small and checkable when it comes.

- Every interruption is already one event. The reaper writes `requeued` or `dead` with `reason: "lease expired"`, the previous `owner`, the `attempt` and `keeper` (whether the attempt had a run directory, so the keeper lane or the direct lane). `test_acp_kill9_daemon_restarts_same_session` asserts the shape.
- The rule to add is a single place: `reap` in `src/queue.ts` decides the next status from `attempts<max_attempts`. Charging nothing means that statement uses the attempts minus the interruptions of the attempt, where an interruption is a lease expiry whose previous owner was a daemon (the event above) and not a failure of the job itself.
- The check is a scenario, not new machinery: kill the daemon (direct lane) or the keeper and the daemon (keeper lane) under a job with `--max-attempts 1`. Today the job ends `dead`. After the change it must end `done` with the interruption counted apart. The bench scenario `orchestrator-kill` from the readoption design can run the same case against the compiled binary.
- A draining stop is checkable the same way: stop the daemon with SIGTERM while a direct-lane job runs and assert that the job is finished or handed off before exit. In the keeper lane the 10 minute lease extension (`HANDOFF_S`) already plays that part.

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
- https://www.erlang.org/doc/system/eff_guide_processes.html
- https://doc.akka.io/libraries/akka-core/current/general/actor-systems.html
- https://www.rivet.dev/docs/actors/ and https://www.rivet.dev/docs/actors/lifecycle/
