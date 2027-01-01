// Dispatcher daemon: claim loop, subprocess execution, lease heartbeat, reaper.
// cmd jobs run as shell children; acp jobs (port of the Python ACP lane) go through
// spawnAcpJob in acp.ts: JSON-RPC over the agent's stdio, session persisted for resume.
// Python's Popen raised OSError synchronously and the loop recorded `failed` (daemon.py:307-309);
// node reports the same failures asynchronously as an `error` event on the ChildProcess, so
// spawnJob passes the running list down and spawnRaw marks the entry on error instead of
// letting the unhandled event crash the daemon.

import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dbPath } from "./env.ts";
import { Database } from "@cutils/sqlite";
import * as q from "./queue.ts";
import type { AcpHandle } from "./acp.ts";
import { acpPayloadOf, startAcpJob } from "./acp.ts";
import { ConfigError, observabilityFull, slotLimit, validateConfig } from "./config.ts";
import { argv0Of, matchToolClass, projectKey, shlexSplit, toolSlotKey, which } from "./toolclass.ts";
import * as up from "./upgrade.ts";
import { classify, driftRows, listProcs } from "./audit.ts";
import { ProviderClient, resolveProvider } from "./provider.ts";
import { claimOne, settleTask, renewTask, replayOutbox, heldClaims, heldClaimCount, settledProof, sanitizedConfig, renewBeforeS, DEFAULT_BRIDGE } from "./provider-bridge.ts";
import { preemptionConfig, preemptCandidates, preemptionEnabled } from "./preemption.ts";
import type { ProviderBridgeStats } from "./provider-bridge.ts";
// Effect v4 for the daemon's async machinery: the claim loop, the backoff
// sleep, the stop contract and the singleton-takeover probe. Deep module paths
// keep the static build small (each Effect module compiles on its own) and the
// import style is function-style, which is what Effect v4's tree-shaking
// expects.
import { gen, runPromise, race, sleep, succeed, sync, promise } from "effect/Effect";
import type { Effect } from "effect/Effect";
import { makeUnsafe as makeDeferredUnsafe, await as awaitDeferred, doneUnsafe as completeDeferred } from "effect/Deferred";
import { millis as durationMillis } from "effect/Duration";

const BACKOFF_MAX = 2.0;
const BACKOFF_MIN = 0.05;
// How long the daemon may take to shut down after SIGTERM/SIGINT before it
// exits anyway. The normal path is milliseconds; the budget exists so a
// pathological close can never make the daemon look like it ignores the
// signal (measured on v0.1.3: 29 s of 100% CPU before the process fell out).
const SHUTDOWN_BUDGET_MS = 5000;
const SH = process.platform === "win32" ? "cmd.exe" : "/bin/sh";

// Completing a Deferred from outside the Effect world (a signal handler)
// needs the completion effect, not the value: doneUnsafe takes an Effect.
function syncStop(): Effect<"stop"> {
  return succeed("stop" as const);
}

function syncInterrupt(): Effect<"interrupt"> {
  return succeed("interrupt" as const);
}

interface Running {
  jid: number;
  proc: cp.ChildProcess;
  spawnErrored?: boolean;
}

// A job adopted from a previous daemon: its process survived the handoff, so
// this daemon holds the lease and the heartbeat but has no child handle. The
// job's completion is detected through the process group, not through an
// exit event, because the child belongs to the daemon that is gone.
interface Adopted {
  jid: number;
  pgid: number;
}

// An in-flight ACP agent-session job: the spawnAcpJob promise drives the protocol
// (session/new or session/load, then session/prompt) and settles on completion.
interface RunningAcp {
  jid: number;
  handle: AcpHandle;
  settled: boolean;
}

class Parked {
  key: string;
  constructor(key: string) {
    this.key = key;
  }
}

// The process group a job's survivor runs under, read back from the job row.
// The row keeps the pgid across a handoff, so this is the group the previous
// daemon's child is still in.
function adoptedPgid(db: Database, jid: number): number {
  const row = q.qOne(db, "SELECT pgid FROM jobs WHERE id=?", [jid]) as { pgid: number | null } | null;
  return row === null || row.pgid === null ? 0 : row.pgid;
}

// Is a process group still running? kill(pid, 0) delivers no signal; EPERM
// means it exists but belongs to someone else, which still counts as alive.
function groupAlive(pgid: number): boolean {
  if (pgid <= 1) {
    return false;
  }
  try {
    process.kill(pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}




function auditSpawn(db: Database, jid: number, argv0: string, cls: string, proj: string): void {
  q.qRun(db, "INSERT INTO spawn_audit(ts,job_id,argv0,tool_class,project) VALUES(?,?,?,?,?)", [
    Date.now() / 1000,
    jid,
    argv0,
    cls,
    proj,
  ]);
}

function acquireToolLease(db: Database, jid: number, key: string, cost: number): boolean {
  return q.acquireLease(db, key, "job:" + jid, cost) !== null;
}

interface DeadlineRow {
  deadline_at: number | null;
}

// Absolute epoch-second deadline of this attempt, set at claim; empty when the job has no cap.
function deadlineEnv(db: Database, jid: number): string {
  const rows = q.qAll(db, "SELECT deadline_at FROM jobs WHERE id=?", [jid]) as DeadlineRow[];
  if (rows.length === 0 || rows[0].deadline_at === null) {
    return "";
  }
  return String(rows[0].deadline_at);
}

interface AttemptRow {
  attempts: number;
  max_attempts: number;
}

// Attempt numbers let a retried job detect replay and stay idempotent (D17:
// at-least-once execution means a killed attempt can replay side effects).
function attemptEnv(db: Database, jid: number): { attempt: string; maxAttempts: string } {
  const rows = q.qAll(db, "SELECT attempts, max_attempts FROM jobs WHERE id=?", [jid]) as AttemptRow[];
  if (rows.length === 0) {
    return { attempt: "", maxAttempts: "" };
  }
  return { attempt: String(rows[0].attempts), maxAttempts: String(rows[0].max_attempts) };
}

function jobEnv(jid: number, deadlineAt: string, attempt: string, maxAttempts: string): Record<string, string> {
  const e: Record<string, string> = {};
  for (const k of Object.keys(process.env)) {
    const v = process.env[k];
    if (v !== undefined && !k.startsWith("COORDINATE_") && !k.startsWith("FLEET_")) {
      e[k] = v;
    }
  }
  e["COORDINATE_JOB_ID"] = String(jid);
  e["FLEET_JOB_ID"] = String(jid);
  e["COORDINATE_MACHINE"] = q.MACHINE;
  e["FLEET_MACHINE"] = q.MACHINE;
  e["COORDINATE_DB"] = dbPath();
  e["FLEET_DB"] = dbPath();
  e["COORDINATE_DEADLINE_AT"] = deadlineAt;
  e["FLEET_DEADLINE_AT"] = deadlineAt;
  e["COORDINATE_ATTEMPT"] = attempt;
  e["COORDINATE_MAX_ATTEMPTS"] = maxAttempts;
  return e;
}

function spawnJob(db: Database, jid: number, owner: string, kind: string, payload: q.Payload, running: Running[], runningAcp: RunningAcp[]): cp.ChildProcess {
  if (kind === "acp") {
    // ACP lane: no tool-class matching, no shell; the agent gets pipes and JSON-RPC.
    // Its stdout carries the protocol, so only stderr goes to a log file.
    const att = attemptEnv(db, jid);
    const attempt = Number(att.attempt);
    const opened = q.openLogFiles(jid, attempt, false);
    if (opened !== null) {
      q.recordLogFiles(db, jid, attempt, opened.pair);
    }
    const handle = startAcpJob(
      db,
      jid,
      owner,
      acpPayloadOf(payload),
      jobEnv(jid, deadlineEnv(db, jid), att.attempt, att.maxAttempts),
      opened === null ? null : opened.stderrFd,
    );
    runningAcp.push({ jid, handle, settled: false });
    return handle.proc;
  }
  const argv0 = argv0Of(kind, payload);
  if (argv0 === null) {
    return spawnRaw(db, jid, owner, kind, payload, running);
  }
  const resolved = which(argv0);
  const m = matchToolClass(resolved === null ? argv0 : resolved);
  if (m === null) {
    return spawnRaw(db, jid, owner, kind, payload, running);
  }
  const proj = projectKey(payload.cwd);
  auditSpawn(db, jid, argv0, m.cls, proj);
  const key = toolSlotKey(m.cls, proj);
  if (m.cost > slotLimit(key)) {
    // never grantable: config error, not contention
    q.finish(db, jid, owner, "failed");
    throw new Parked(key);
  }
  if (!acquireToolLease(db, jid, key, m.cost)) {
    q.waitOn(db, jid, key); // D7 park-at-boundary
    throw new Parked(key);
  }
  return spawnRaw(db, jid, owner, kind, payload, running);
}

function spawnRaw(db: Database, jid: number, owner: string, kind: string, payload: q.Payload, running: Running[]): cp.ChildProcess {
  const cmd = payload.cmd;
  // Output capture: the child's stdout and stderr fds are the attempt's log
  // files when they open; otherwise the daemon inherits (the old behavior).
  // The files open only after every parking boundary, so a job that goes back
  // to waiting_on never gets an empty phantom attempt log.
  const attemptNow = q.currentAttempt(db, jid);
  const opened = q.openLogFiles(jid, attemptNow, true);
  let logFds: { stdoutFd: number; stderrFd: number } | null = null;
  if (opened !== null) {
    q.recordLogFiles(db, jid, attemptNow, opened.pair);
    logFds = { stdoutFd: opened.stdoutFd, stderrFd: opened.stderrFd };
  }
  const stdio: ("ignore" | "inherit" | number)[] =
    logFds === null ? ["ignore", "inherit", "inherit"] : ["ignore", logFds.stdoutFd, logFds.stderrFd];
  const att = attemptEnv(db, jid);
  const opts = { cwd: payload.cwd === null ? undefined : payload.cwd, detached: true, env: jobEnv(jid, deadlineEnv(db, jid), att.attempt, att.maxAttempts), stdio };
  const win = process.platform === "win32";
  const proc =
    typeof cmd === "string"
      ? win
        ? cp.spawn(SH, ["/c", cmd], opts)
        : cp.spawn(SH, ["-c", cmd], opts)
      : cp.spawn(cmd[0], cmd.slice(1), opts);
  // The parent's copies of the fds close right after the spawn: the child
  // holds its own dup2'd copies, and an open parent fd would keep the log
  // files' contents in the kernel buffer past the child's exit.
  if (logFds !== null) {
    fs.closeSync(logFds.stdoutFd);
    fs.closeSync(logFds.stderrFd);
  }
  // The handler must be attached before the pid check: on Linux, cp.spawn reports ENOENT
  // with pid already undefined, and the 'error' event still arrives on the next tick. An
  // unhandled 'error' event crashes the whole daemon.
  proc.on("error", (err: Error) => {
    const r = running.find((x) => x.jid === jid);
    if (r !== undefined) {
      r.spawnErrored = true;
    }
    const event = q.finish(db, jid, owner, "failed", "spawn failed: " + err.message, null);
    if (event !== null) {
      q.release(db, event);
    }
  });
  if (proc.pid === undefined || proc.pid === null) {
    // Spawn failed synchronously (bad cwd, permission): Python's Popen would have raised here.
    q.finish(db, jid, owner, "failed", "spawn failed");
    return proc;
  }
  q.setProc(db, jid, owner, proc.pid);
  return proc;
}

function killGroup(proc: cp.ChildProcess): void {
  const pid = proc.pid;
  if (pid === undefined || pid === null || pid <= 1) {
    return;
  }
  if (process.platform === "win32") {
    // Windows has no process groups: the detached child is its own leader, so
    // the direct pid is the best available kill target. Sibling leaks in a
    // shell pipeline are accepted for v0.1.0 (the shim runs one command).
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

// Whether this daemon's own running lists track a job. A tracked job is killed
// through its child handle, so the recorded pgid must not also be signalled:
// the two are the same process group, and a second kill would be redundant.
function trackedHere(jid: number, running: Running[], runningAcp: RunningAcp[]): boolean {
  for (const r of running) {
    if (r.jid === jid) return true;
  }
  for (const ra of runningAcp) {
    if (ra.jid === jid) return true;
  }
  return false;
}

// Startup can race another process that is still initializing or checkpointing
// the queue database. That lock is transient, just like lock loss inside the
// claim loop, so the daemon retries it instead of exiting before the first turn.
async function retryStartup<T>(op: () => T): Promise<T> {
  let last: unknown = null;
  for (let i = 0; i < 5; i++) {
    try {
      return op();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/locked|busy/i.test(msg)) {
        throw e;
      }
      last = e;
      if (i < 4) {
        await runPromise(sleep(durationMillis(150 + i * 100)));
      }
    }
  }
  throw last;
}

async function connectWithRetry(): Promise<Database> {
  return retryStartup(() => q.connect());
}

export async function run(): Promise<void> {
  try {
    validateConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write("coordinate: invalid config: " + e.message + "\n");
    } else {
      process.stderr.write("coordinate: " + String(e instanceof Error ? e.message : e) + "\n");
    }
    process.exit(1);
  }
  const db = await connectWithRetry();
  const owner = os.hostname() + ":" + process.pid;
  // Singleton: only one dispatcher per DB. The claim is atomic against the
  // daemon table row (SQLite-only, no flock/pgrep); a stale heartbeat from a
  // crashed daemon is claimable, a fresh one refuses this start. A SIGKILLed
  // daemon can leave a "fresh" heartbeat behind for up to one lease interval,
  // so on conflict this start briefly probes the row: a heartbeat that stops
  // advancing belongs to a dead daemon and is taken over instead.
  const conflict: { v: number | null } = { v: null };
  if (!(await retryStartup(() => q.claimDaemon(db, process.pid, conflict)))) {
    const ts0 = q.daemonHeartbeatTs(db);
    let takenOver = false;
    // The takeover probe waits a second per attempt and gives up early when
    // SIGINT arrives, so an interrupted start does not linger.
    const interrupt = makeDeferredUnsafe<"interrupt">();
    const onSigint = (): void => {
      completeDeferred(interrupt, syncInterrupt());
    };
    process.once("SIGINT", onSigint);
    try {
      for (let i = 0; i < 8; i++) {
        const signal = await runPromise(
          race(sleep(durationMillis(1000)), awaitDeferred(interrupt)),
        );
        if (signal === "interrupt") {
          break;
        }
        if (await retryStartup(() => q.claimDaemon(db, process.pid, conflict))) {
          takenOver = true;
          break;
        }
        if (q.daemonHeartbeatTs(db) !== ts0) {
          break; // row refreshed: the other daemon is alive
        }
      }
    } finally {
      process.removeListener("SIGINT", onSigint);
    }
    if (!takenOver) {
      process.stderr.write("daemon already running (pid " + conflict.v + ")\n");
      db.close();
      process.exit(1);
    }
  }
  const running: Running[] = [];
  const runningAcp: RunningAcp[] = [];
  const adopted: Adopted[] = [];
  let delay = BACKOFF_MIN;
  let lastHb = 0.0;
  let lastReap = 0.0;
  let lastAudit = 0.0;
  // The pids the last audit saw as drift, so the tick only emits an event when
  // the set changes. A session that stays unseated is reported once, not on
  // every tick (event noise is how a drift signal gets ignored).
  let auditDrift = new Set<number>();
  // Implicit upgrade surface: when this daemon runs a compiled coordinate
  // binary (not the node shim), watch the binary file itself. A package
  // manager swap (mise/brew/install.sh) changes the inode or contents; once
  // the change is stable across two checks the daemon spawns its replacement
  // and exits through the normal stop path — so `mise upgrade` alone is the
  // whole upgrade procedure. Safe by the durability contract. Opt out with
  // COORDINATE_NO_AUTO_UPGRADE=1.
  const selfBin = path.basename(process.execPath).startsWith("coordinate") ? process.execPath : null;
  const fp0 = selfBin === null ? null : up.binFingerprint(selfBin);
  let fpPending: up.BinFingerprint | null = null;
  // Stop contract (ARCHITECTURE.md, durability): agents keep working when the orchestrator
  // stops. SIGTERM/SIGINT stop the claim loop and exit cleanly; running children are detached
  // (handles unref'd) and left alive. The next daemon start reaps their expired leases (X3).
  // Effect models the stop signal as a Deferred the loop races against its sleep:
  // the signal handler completes the Deferred, which wakes the sleep at once.
  //
  // The handler does the minimum: it marks the stop and wakes the loop. Closing
  // the DB happens once, after the loop has drained, in the shutdown path below.
  // Closing inside the handler is what made SIGTERM and SIGINT look ignored:
  // Node only delivers signal handlers between macrotasks, so a long
  // synchronous close inside the handler delayed the handler's own completion
  // and the user saw a daemon that burned CPU until it eventually fell out
  // (measured 29 s on a churned queue, v0.1.3).
  const stopSignal = makeDeferredUnsafe<"stop">();
  let stopping = false;
  let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    for (const r of running) {
      r.proc.unref();
      // Detached children keep their own process group; no kill: the job outlives the daemon.
    }
    completeDeferred(stopSignal, syncStop());
    // Backstop: if the loop does not reach the shutdown path in time, leave
    // anyway. A daemon that ignores its stop signal is worse than one that
    // exits with an unfinished checkpoint: the queue state is durable in the
    // WAL and the next start reaps the expired leases.
    shutdownTimer = setTimeout(() => {
      process.stderr.write("coordinate: shutdown exceeded " + String(SHUTDOWN_BUDGET_MS) + "ms, exiting\n");
      process.exit(0);
    }, SHUTDOWN_BUDGET_MS);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const exitProc = (r: Running, code: number | null): void => {
    // The exit code rides in the job's outcome column, so the live row says
    // why the attempt failed without reading the event history.
    const note = code === null ? null : code === 0 ? null : "exit code " + String(code);
    const event = q.finish(db, r.jid, owner, code === 0 ? "done" : "failed", note, code);
    if (event !== null) {
      q.release(db, event); // D7 wake: released jobs are picked up by the claim loop
    }
  };

  // Provider bridge state, if a provider is configured. Null means no
  // provider: the daemon works exactly as before. The bridge holds the client
  // and the bridge-level stats; the claim loop below adds provider work to the
  // turn.
  const providerResolution = resolveProvider();
  if (providerResolution.reason !== null) {
    process.stderr.write("coordinate: provider not usable: " + providerResolution.reason + "\n");
  }
  const providerClient = providerResolution.spec === null ? null : new ProviderClient(providerResolution.spec);
  const providerCfg = sanitizedConfig({
    scope: process.env["COORDINATE_PROVIDER_SCOPE"] ?? DEFAULT_BRIDGE.scope,
    labels: {},
    leaseS: Number(process.env["COORDINATE_PROVIDER_LEASE"] ?? DEFAULT_BRIDGE.leaseS),
    waitS: Number(process.env["COORDINATE_PROVIDER_WAIT"] ?? DEFAULT_BRIDGE.waitS),
    pollS: DEFAULT_BRIDGE.pollS,
    cwd: null,
    lane: null,
  });
  const providerStats: ProviderBridgeStats = { claimed: 0, settled: 0, claimLost: 0, outboxPending: 0, lastError: null };
  let lastProviderClaim = 0.0;
  let lastProviderRenew = 0.0;
  let lastProviderFlush = 0.0;
  let lastPreempt = 0.0;
  const preemptCfg = preemptionConfig();
  // The provider's work happens on its own fiber, never inside the local claim
  // loop. A provider that is slow or down must never stall local admission: the
  // local turn has to keep claiming jobs while the provider round trip waits.
  // The fiber is the only writer of the provider tables' network-facing state
  // (claim, renew, settle, replay); the local turn only reads them.
  let providerBusy = false;

  // One turn of the claim loop: reap the timed out, settle the finished jobs,
  // heartbeat the leases, then claim and spawn up to the machine cap.
  const turn = (): boolean => {
    let busy = false;
    const now = Date.now() / 1000;

    // Preemption: shed work the machine no longer wants, so a queued job with
    // more importance can take the slot. The policy is asymmetric on purpose:
    // an agent session is never preempted by a script, and a script is only
    // preempted for a job that outranks it by more than the configured
    // margin. The margin is what stops a stream of nearly-equal priorities
    // from killing each other off.
    //
    // Two phases, in this order, every turn:
    //
    //   1. Commit the requests that are already pending. The pending job's
    //      process is killed first, then its row goes back to the queue. The
    //      order matters: a row that is requeued before the process dies can be
    //      claimed again while the old attempt is still running, and the work
    //      would run twice at once.
    //   2. Request new candidates. The request only records the intent; the
    //      kill happens in phase 1 of the next turn.
    //
    // Phase 2 runs first in the loop's life but phase 1 commits first here, so
    // a request never sits pending longer than one poll interval.
    if (now - lastPreempt >= preemptCfg.pollS) {
      // Phase 1: commit pending requests. The kill comes before the requeue.
      for (const pending of q.pendingPreempts(db)) {
        const reason = pending.preempt_reason === null ? "preempted" : pending.preempt_reason;
        // ACP sessions are asked to stop through the protocol first, so the
        // agent can wind down instead of being killed mid-turn.
        if (pending.kind === "acp") {
          for (let i = runningAcp.length - 1; i >= 0; i--) {
            if (runningAcp[i].jid === pending.id) {
              const sid = runningAcp[i].handle.sessionId;
              if (sid !== null) {
                runningAcp[i].handle.client.cancel(sid);
              }
              killGroup(runningAcp[i].handle.proc);
              runningAcp.splice(i, 1);
            }
          }
        }
        for (let i = running.length - 1; i >= 0; i--) {
          if (running[i].jid === pending.id) {
            killGroup(running[i].proc);
            running.splice(i, 1);
          }
        }
        // The recorded pgid is the fallback for a job whose child the daemon
        // no longer tracks (a resumed lease, a provider-claimed job).
        if (pending.pgid !== null && pending.pgid > 1 && !trackedHere(pending.id, running, runningAcp)) {
          try {
            const target = process.platform === "win32" ? pending.pgid : -pending.pgid;
            process.kill(target, "SIGKILL");
          } catch {
            // already gone
          }
        }
        if (q.preemptJob(db, pending.id, reason)) {
          busy = true;
        }
      }

      // Phase 2: request new candidates, if the policy is on.
      if (preemptionEnabled()) {
        const shed = preemptCandidates(db);
        // One candidate per demanded slot: shedding two running jobs for one
        // waiting job would free capacity nobody asked for and throw away
        // work that had nothing to do with the demand.
        const claimedSlots = new Set<string>();
        for (const cand of shed) {
          if (claimedSlots.has(cand.key)) {
            continue;
          }
          claimedSlots.add(cand.key);
          if (q.requestPreempt(db, cand.jid, "preempted for job " + String(cand.forJid))) {
            busy = true;
          }
        }
      }
      lastPreempt = now;
    }

    for (const row of q.expiredRunning(db)) {
      const payload = JSON.parse(row.payload) as q.Payload;
      if (row.kind === "acp") {
        // Timecap on an ACP job: ask the turn to stop first (best effort), like
        // daemon.py _acp_cancel, then the shared TERM path runs below.
        for (let i = 0; i < runningAcp.length; i++) {
          if (runningAcp[i].jid === row.id) {
            const sid = runningAcp[i].handle.sessionId;
            if (sid !== null) {
              runningAcp[i].handle.client.cancel(sid);
            }
          }
        }
      }
      q.finalizeTimedOut(db, row.id, "max runtime exceeded");
      // cmd lane: no recorded process to kill in this spike beyond best-effort pgid
      if (row.pgid !== null && row.pgid > 1) {
        try {
          // Windows has no process groups; kill the recorded pid directly.
          const target = process.platform === "win32" ? row.pgid : -row.pgid;
          process.kill(target, "SIGTERM");
        } catch {
          // gone
        }
      }
      void payload;
      busy = true;
    }

    // ACP completion poll: the protocol promise settles when the turn ends.
    for (let i = runningAcp.length - 1; i >= 0; i--) {
      const ra = runningAcp[i];
      if (ra.handle.settled) {
        const event = q.finish(db, ra.jid, owner, ra.handle.done && ra.handle.failure === null ? "done" : "failed", ra.handle.failure);
        if (event !== null) {
          q.release(db, event);
        }
        runningAcp.splice(i, 1);
        busy = true;
      }
    }

    for (let i = running.length - 1; i >= 0; i--) {
      const r = running[i];
      // spawn errors: node emits "error"; a missing binary exits with code 127 via sh
      if (r.proc.exitCode !== null || r.proc.signalCode !== null || r.spawnErrored === true) {
        exitProc(r, r.proc.exitCode);
        running.splice(i, 1);
        busy = true;
      }
    }

    // Adopted jobs: the survivor's process group is watched for its natural
    // end. The group is gone when the job is done, and the job's outcome
    // cannot be read from an exit code this daemon never saw, so the job is
    // settled as done when its group ends without a signal we can see. The
    // alternative (leaving it running) leaks a slot forever.
    for (let i = adopted.length - 1; i >= 0; i--) {
      const a = adopted[i];
      if (!groupAlive(a.pgid)) {
        const event = q.finish(db, a.jid, owner, "done", null, null);
        if (event !== null) {
          q.release(db, event);
        }
        adopted.splice(i, 1);
        busy = true;
      }
    }

    if (now - lastHb >= q.LEASE_S / 3) {
      for (let i = running.length - 1; i >= 0; i--) {
        const r = running[i];
        if (!q.heartbeat(db, r.jid, owner)) {
          killGroup(r.proc);
          running.splice(i, 1);
        }
      }
      for (let i = runningAcp.length - 1; i >= 0; i--) {
        const ra = runningAcp[i];
        if (!q.heartbeat(db, ra.jid, owner)) {
          killGroup(ra.handle.proc);
          runningAcp.splice(i, 1);
        }
      }
      for (let i = adopted.length - 1; i >= 0; i--) {
        const a = adopted[i];
        if (!q.heartbeat(db, a.jid, owner)) {
          // The lease is gone from under this daemon (a second daemon took it,
          // or the job was requeued): do not kill the survivor, it belongs to
          // whoever holds the lease now.
          adopted.splice(i, 1);
        }
      }
      lastHb = now;
    }

    if (now - lastReap >= q.LEASE_S / 3) {
      if (selfBin !== null && fp0 !== null && process.env["COORDINATE_NO_AUTO_UPGRADE"] !== "1") {
        const fpNow = up.binFingerprint(selfBin);
        if (fpNow !== null && !up.sameFingerprint(fp0, fpNow)) {
          if (fpPending !== null && up.sameFingerprint(fpPending, fpNow)) {
            // Stable across two checks: the swap is complete. Hand off.
            q.emit(db, null, "upgrade_detected", { bin: selfBin, pid: process.pid });
            process.stderr.write("coordinate: binary changed on disk, spawning replacement daemon\n");
            up.spawnDaemon(selfBin);
            stop();
          } else {
            fpPending = fpNow;
          }
        } else {
          fpPending = null;
        }
      }
      q.reap(db);
      // Generalized lease maintenance: expire TTLs, reap dead pid owners and
      // drain FIFO waiters, so grants land even when no acquirer is polling
      // (async consumers such as parked jobs depend on this).
      {
        using _tx = q.writeTx(db);
        q.maintainLeases(db, []);
      }
      lastReap = now;
    }

    // Observability tick (seats-audit-design.md section 5): under
    // observability=full, run the audit every lease TTL and emit a
    // session_drift event when the drift set changes. Report-only: the audit
    // never signals a process. In queue-only mode the daemon does not audit.
    if (observabilityFull() && now - lastAudit >= q.LEASE_S) {
      try {
        const groups = q.jobProcessGroups(db);
        const rows = classify({
          procs: listProcs(),
          leaseOwners: q.listLeases(db).map((l) => ({ owner: l.owner_id, key: l.key })),
          runningJobs: groups.running,
          parkedJobs: groups.parked,
          nowPid: process.pid,
        });
        const drift = driftRows(rows);
        const next = new Set<number>(drift.map((r) => r.pid));
        const changed = next.size !== auditDrift.size || [...next].some((pid) => !auditDrift.has(pid));
        if (changed) {
          q.emit(db, null, "session_drift", {
            unseated: drift.map((r) => ({ pid: r.pid, cls: r.cls, argv0: r.argv0, detail: r.detail })),
            totals: rows.length,
          });
          auditDrift = next;
        }
        lastAudit = now;
      } catch (e) {
        // A failed audit must never take the claim loop down; the next tick retries.
        process.stderr.write("coordinate: audit tick failed: " + (e instanceof Error ? e.message : String(e)) + "\n");
      }
    }

    // Singleton heartbeat: refresh the daemon row every tick so doctor can
    // tell an idle dispatcher from a dead one (fresh ts = alive).
    q.daemonHeartbeat(db, process.pid);

    // The cap is read per turn, so `coordinate cap set` raises or lowers it
    // without a daemon restart. Lowering never interrupts the jobs already
    // running: the loop simply stops claiming until the count drains.
    while (running.length + runningAcp.length + adopted.length < q.machineCap(db)) {
      const got = q.claim(db, owner);
      if (got === null) {
        break;
      }
      busy = true;
      if (got.adopted === true) {
        // The survivor belongs to the previous daemon: its process is still
        // running under the pgid recorded in the job row. Adopting means
        // holding the lease and the heartbeat without spawning anything, and
        // watching the group for the job's natural end. A spawn here would
        // start a second attempt beside the survivor.
        adopted.push({ jid: got.jid, pgid: adoptedPgid(db, got.jid) });
        continue;
      }
      try {
        const proc = spawnJob(db, got.jid, owner, got.kind, got.payload, running, runningAcp);
        if (got.kind !== "acp") {
          // ACP jobs are tracked in runningAcp; their proc exit is not the completion signal.
          running.push({ jid: got.jid, proc });
        }
      } catch (e) {
        if (e instanceof Parked) {
          busy = true; // parked at the heavy-spawn boundary, no worker spawned
        } else {
          q.finish(db, got.jid, owner, "failed");
        }
      }
    }

    return busy;
  };

// One provider turn: claim one task, renew due leases, settle finished jobs,
// flush the outbox. Runs in its own loop, never inside the local claim loop,
// so a slow or dead provider cannot stall local admission. Every provider call
// is awaited here; the local loop only reads the provider tables this writes.
async function providerTick(): Promise<boolean> {
  if (providerClient === null) {
    return false;
  }
  let busy = false;
  const now = Date.now() / 1000;

  // 1. Claim one task per turn (rate-limited by pollS), and never hold more
  //    than the machine can run: a busy device must not hoard provider leases.
  if (now - lastProviderClaim >= providerCfg.pollS && heldClaimCount(db) < q.machineCap(db)) {
    try {
      const jid = await claimOne(db, providerClient, providerCfg, providerStats);
      if (jid !== null) {
        busy = true;
      }
    } catch {
      // A provider failure is not the daemon's failure: try again next tick.
    }
    lastProviderClaim = now;
  }

  // 2. Renew provider claims for jobs whose lease is due. A queued job holds a
  //    provider lease too, so it is renewed as well: otherwise the provider
  //    hands the task to another holder while this machine still has it queued.
  if (now - lastProviderRenew >= renewBeforeS(providerCfg)) {
    for (const held of heldClaims(db)) {
      let result: "renewed" | "lost" | "unreachable" = "unreachable";
      try {
        result = await renewTask(db, providerClient, held.taskId, held.epoch, held.token, providerCfg.leaseS);
      } catch {
        result = "unreachable";
      }
      if (result === "renewed") {
        continue;
      }
      if (result !== "lost") {
        // The provider is unreachable or the write failed for another reason.
        // Do NOT stop the work: the provider may simply be down. The next tick
        // tries again.
        continue;
      }
      // The claim is definitively over: the provider gave the task away. This
      // machine can no longer report the work as its own, so it stops.
      const runningIdx = running.findIndex((r) => r.jid === held.jid);
      if (runningIdx !== -1) {
        killGroup(running[runningIdx].proc);
        running.splice(runningIdx, 1);
      }
      const acpIdx = runningAcp.findIndex((r) => r.jid === held.jid);
      if (acpIdx !== -1) {
        killGroup(runningAcp[acpIdx].handle.proc);
        runningAcp.splice(acpIdx, 1);
      }
      if (held.status === "running") {
        q.finalizeTimedOut(db, held.jid, "provider claim lost");
      } else {
        q.cancel(db, held.jid);
      }
      busy = true;
    }
    lastProviderRenew = now;
  }

  // 3. Settle provider tasks for jobs that have finished (terminal state).
  //    A finished job whose provider task is still claimed owes the provider a
  //    report. The epoch and token fence the write, so a task the provider has
  //    since given away refuses it and is recorded as claim_lost instead.
  const finishedWithProvider = q.qAll(
    db,
    "SELECT j.id AS jid, j.status AS status, b.task_id AS task_id, b.epoch AS epoch, b.token AS token " +
      "FROM jobs j JOIN provider_tasks b ON b.task_id = json_extract(j.payload, '$.provider_task') " +
      "WHERE j.status IN ('done','failed','dead','timed_out') AND b.state='claimed'",
    [],
  ) as { jid: number; status: string; task_id: string; epoch: number; token: string }[];
  for (const row of finishedWithProvider) {
    const ok = row.status === "done";
    const outcome = q.qOne(db, "SELECT outcome FROM jobs WHERE id=?", [row.jid]) as { outcome: string | null } | null;
    const text = outcome?.outcome ?? (ok ? "completed" : "failed");
    try {
      await settleTask(db, providerClient, row.task_id, row.epoch, row.token, ok, text.slice(0, 1000), providerStats);
    } catch {
      // The bridge itself never throws, but a bug in it must not kill the loop.
    }
    busy = true;
  }

  // 4. Flush the outbox (replay writes the provider could not take).
  if (now - lastProviderFlush >= 30) {
    try {
      const sent = await replayOutbox(db, providerClient, providerStats);
      if (sent > 0) {
        busy = true;
      }
    } catch {
      // ignore
    }
    lastProviderFlush = now;
  }

  return busy;
}

// The provider loop: one turn every providerCfg.pollS seconds, independent of
// the local claim loop. Its lifetime is the daemon's: the stop signal ends it,
// and a slow provider never delays local admission. The stop flag is written by
// the signal handler, which this loop reads on every turn.
async function providerLoop(): Promise<void> {
  while (true) {
    if (stopping) {
      break;
    }
    try {
      providerBusy = await providerTick();
    } catch (e) {
      // A provider error is never fatal to the daemon.
      process.stderr.write("coordinate: provider tick failed: " + (e instanceof Error ? e.message : String(e)) + "\n");
    }
    // Sleep in short slices so a stop is noticed within a second even when a
    // provider round trip is in flight.
    for (let i = 0; i < providerCfg.pollS * 10; i++) {
      if (stopping) {
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
  }
}

// The claim loop: a turn, then a backoff sleep that a stop signal cuts
// short. The sleep is a real timer (issue #5: a setImmediate pump spins one
// core at ~100%), so the daemon parks in the kernel while idle and still
// delivers SIGTERM/SIGINT between macrotasks.
//
// A turn can lose a race for the SQLite write lock (another process holds
// it, or WAL setup needs an exclusive lock). That is transient, so the turn
// is retried on the next tick instead of killing the daemon: an unhandled
// SQLITE_BUSY here used to exit the process and lose the queue with it.
const program = gen(function* () {
  // Start the provider loop as a detached fiber. It shares the db handle with
  // the local loop; SQLite serializes the writes. A provider that never
  // answers leaves this loop free to claim local work.
  if (providerClient !== null) {
    void providerLoop();
  }
  while (true) {
    let busy = false;
    try {
      busy = yield* sync(() => turn());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/locked|busy/i.test(msg)) {
        // Transient lock contention: back off a little and try again.
        process.stderr.write("coordinate: database busy, retrying: " + msg + "\n");
        delay = Math.max(delay, 0.1);
      } else {
        throw e;
      }
    }
    delay = busy ? BACKOFF_MIN : Math.min(delay * 2, BACKOFF_MAX);
    const signal = yield* race(sleep(durationMillis(delay * 1000)), awaitDeferred(stopSignal));
    if (signal === "stop") {
      return;
    }
  }
});

  await runPromise(program);
  // Shutdown path: the loop has drained, running children are detached, so
  // closing the DB here is safe. The statement-tracking helpers in queue.ts
  // keep the tracked list short, so this close is milliseconds, not seconds.
  try {
    // Hand off the leases before releasing the daemon row. A lease left to
    // expire after this exit is reaped by the next daemon, and the reaper
    // kills the job's process group. The children here are alive and detached:
    // killing them on a planned handoff is the bug this call prevents. Their
    // leases are released so the next daemon re-claims the jobs and adopts
    // the surviving process groups instead of starting the work over.
    q.releaseOnHandoff(db, owner);
    // A cleanly stopped daemon holds no claim: releasing the row lets a
    // replacement (auto-upgrade or `daemon restart`) take over at once
    // instead of waiting out the staleness probe.
    q.qRun(db, "DELETE FROM daemon WHERE id=1 AND pid=?", [process.pid]);
    db.close();
  } catch {
    // already closed by a concurrent turn
  }
  if (shutdownTimer !== null) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
}
