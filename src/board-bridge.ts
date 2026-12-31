// The board bridge: coordinate's side of the board protocol.
//
// What it does:
//   1. Claims ready tasks from a board channel and turns them into local
//      coordinate jobs, so the device's own admission control (caps, lanes,
//      tool leases) still decides when the work runs.
//   2. Renews the board claim while the work runs, so the board knows the task
//      is still held.
//   3. Settles the board task when the local job ends: complete, fail, or
//      release. The settlement carries the claim's epoch and token, so a
//      holder whose lease ran out cannot report a task another agent took.
//   4. Replays what the board could not take while it was down.
//
// Why the split: the board is the coordination surface (who holds what, across
// devices), and coordinate is the execution surface (what runs on this box,
// under this box's caps). The bridge is the only place the two meet, so the
// board's fencing and the device's admission never contradict each other.

import { Database } from "@cutils/sqlite";
import { BoardClient, BoardError, type BoardClaim, type BoardTask } from "./board.ts";
import * as q from "./queue.ts";

export interface BridgeConfig {
  /** The channel the bridge claims tasks from, e.g. "work/". */
  channel: string;
  /** The labels a task must have to be claimed, e.g. { type: "agent" }. */
  labels: Record<string, string>;
  /** How long the board's claim lasts, in seconds. */
  leaseS: number;
  /** How long one claim call waits for a task to appear, in seconds. */
  waitS: number;
  /** How often the bridge looks for work, in seconds. */
  pollS: number;
  /** The working directory a claimed task runs in. */
  cwd: string | null;
  /** The lane a claimed task's job spends on. */
  lane: string | null;
}

export interface BridgeStats {
  claimed: number;
  settled: number;
  claimLost: number;
  outboxPending: number;
  lastError: string | null;
}

export const DEFAULT_BRIDGE: BridgeConfig = {
  channel: "work/",
  labels: {},
  leaseS: 900,
  waitS: 0,
  pollS: 5,
  cwd: null,
  lane: null,
};

// The board's lease is at most an hour and at least 30 seconds.
export function clampLeaseS(v: number): number {
  if (!Number.isFinite(v)) {
    return 900;
  }
  return Math.min(3600, Math.max(30, Math.floor(v)));
}

// The board's claim wait is at most 300 seconds.
export function clampWaitS(v: number): number {
  if (!Number.isFinite(v)) {
    return 0;
  }
  return Math.min(300, Math.max(0, Math.floor(v)));
}

// The payload of the job a claimed task becomes. The board task's text is the
// instruction; the labels say what kind of work it is, so a reader can see
// what the job is for without opening the board.
export interface BridgeJob {
  kind: string;
  payload: q.Payload;
  lane: string | null;
}

// Turn a board task into a local job. A task's text is the command to run,
// unless it names an agent, in which case it is an ACP session.
//
// The task's labels decide the shape:
//   type=agent  -> an ACP agent session; the text is the prompt
//   type=tool   -> a command; the text is the command line
//   (default)   -> a command
export function taskToJob(task: BoardTask, cfg: BridgeConfig): BridgeJob {
  const text = task.text.trim();
  const kind = task.labels["type"] === "agent" ? "acp" : "cmd";
  const payload: q.Payload = {
    cmd: kind === "cmd" ? text : "",
    cwd: cfg.cwd,
    repo: null,
    slots: null,
    session: null,
    lane: cfg.lane,
    agent: null,
    prompt: kind === "acp" ? text : null,
    registry: null,
    board_task: task.id,
  };
  return { kind: kind, payload: payload, lane: cfg.lane };
}

// Claim one task and turn it into a local job. Returns null when there was
// nothing to claim, or when the board could not be reached.
export async function claimOne(
  db: Database,
  client: BoardClient,
  cfg: BridgeConfig,
  stats: BridgeStats,
): Promise<number | null> {
  let claimed: { task: BoardTask; claim: BoardClaim } | null;
  try {
    claimed = await client.claimTask(cfg.channel, cfg.labels, cfg.leaseS, cfg.waitS);
  } catch (e) {
    stats.lastError = e instanceof Error ? e.message : String(e);
    return null;
  }
  if (claimed === null) {
    return null;
  }
  const task = claimed.task;
  const claim = claimed.claim;
  const job = taskToJob(task, cfg);
  const jid = q.enqueue(db, job.payload, 0, 3, null, null, job.kind, job.lane);
  q.recordBoardTask(db, task.id, cfg.channel, claim.epoch, claim.token, claim.until);
  stats.claimed += 1;
  return jid;
}

// Settle a board task from a local job's outcome.
//
// The write carries the claim's epoch and token, so the board refuses it when
// the claim is over: the job then did not hold the task, and the board says so
// rather than taking a stale report.
//
// Returns true when the board took the settlement.
export async function settleTask(
  db: Database,
  client: BoardClient,
  taskId: string,
  epoch: number,
  token: string,
  ok: boolean,
  outcome: string,
  stats: BridgeStats,
): Promise<boolean> {
  const state = ok ? "completed" : "failed";
  try {
    if (ok) {
      await client.completeTask(taskId, { epoch: epoch, token: token, until: "" }, outcome);
    } else {
      await client.failTask(taskId, { epoch: epoch, token: token, until: "" }, outcome);
    }
    q.settleBoardTask(db, taskId, epoch, state, outcome);
    stats.settled += 1;
    return true;
  } catch (e) {
    if (e instanceof BoardError && e.claimLost) {
      // The claim was over: another agent holds the task now, or the task was
      // settled or released. The local job's work is not the board's record.
      q.settleBoardTask(db, taskId, epoch, "claim_lost", outcome);
      stats.claimLost += 1;
      return false;
    }
    // The board is down or refused for another reason: keep the write and
    // replay it later. A settlement that waits is better than one that is lost.
    const kind = ok ? "complete" : "fail";
    const payload: Record<string, unknown> = ok ? { result: outcome } : { reason: outcome };
    q.enqueueOutbox(db, kind, taskId, epoch, token, payload);
    stats.lastError = e instanceof Error ? e.message : String(e);
    return false;
  }
}

// Renew the board claim of a task whose local job is still held. A claim that
// is over means the board gave the task away: the local job must stop.
// Returns "renewed", "lost" (the board refused the claim), or "unreachable"
// (the board could not answer; the work keeps going).
export async function renewTask(
  db: Database,
  client: BoardClient,
  taskId: string,
  epoch: number,
  token: string,
  leaseS: number,
): Promise<"renewed" | "lost" | "unreachable"> {
  try {
    const until = await client.renewTask(taskId, { epoch: epoch, token: token, until: "" }, leaseS);
    q.renewBoardTask(db, taskId, epoch, until);
    return "renewed";
  } catch (e) {
    if (e instanceof BoardError && e.claimLost) {
      q.settleBoardTask(db, taskId, epoch, "claim_lost", "the board lease ran out");
      return "lost";
    }
    return "unreachable";
  }
}

// Replay the writes the board did not take. A write the board refuses because
// its claim is over is dropped: replaying it would only fail again.
export async function replayOutbox(db: Database, client: BoardClient, stats: BridgeStats): Promise<number> {
  const rows = q.pendingOutbox(db, 20);
  let sent = 0;
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      q.dropOutbox(db, row.id);
      continue;
    }
    try {
      if (row.kind === "complete") {
        await client.completeTask(row.task_id, { epoch: row.epoch, token: row.token, until: "" }, String(payload["result"] ?? ""));
      } else if (row.kind === "fail") {
        await client.failTask(row.task_id, { epoch: row.epoch, token: row.token, until: "" }, String(payload["reason"] ?? ""));
      } else if (row.kind === "release") {
        await client.releaseTask(row.task_id, { epoch: row.epoch, token: row.token, until: "" });
      }
      q.markOutboxSent(db, row.id);
      q.settleBoardTask(db, row.task_id, row.epoch, row.kind === "complete" ? "completed" : row.kind === "fail" ? "failed" : "released", null);
      sent += 1;
    } catch (e) {
      if (e instanceof BoardError && e.claimLost) {
        q.dropOutbox(db, row.id);
        q.settleBoardTask(db, row.task_id, row.epoch, "claim_lost", null);
        continue;
      }
      q.backoffOutbox(db, row.id);
      stats.lastError = e instanceof Error ? e.message : String(e);
      break;
    }
  }
  return sent;
}

// The local jobs whose board task is still claimed, and whose board lease is
// due for a renewal.
export interface LiveBoardJob {
  jid: number;
  taskId: string;
  epoch: number;
  token: string;
  leaseUntil: string;
}

// Find the running jobs whose board claim needs renewing. A claim is renewed
// at a third of its lease, so a slow heartbeat leaves room for one retry.
export function liveBoardJobs(db: Database, renewBeforeS: number): LiveBoardJob[] {
  const now = Date.now() / 1000;
  const rows = q.qAll(
    db,
    "SELECT j.id AS jid, b.task_id AS task_id, b.epoch AS epoch, b.token AS token, b.lease_until AS lease_until " +
      "FROM jobs j JOIN board_tasks b ON b.task_id = json_extract(j.payload, '$.board_task') " +
      "WHERE j.status='running' AND b.state='claimed' AND b.lease_until IS NOT NULL",
    [],
  ) as { jid: number; task_id: string; epoch: number; token: string; lease_until: string }[];
  const out: LiveBoardJob[] = [];
  for (const r of rows) {
    const until = Date.parse(r.lease_until);
    if (Number.isNaN(until)) {
      continue;
    }
    if (until / 1000 - now <= renewBeforeS) {
      out.push({ jid: r.jid, taskId: r.task_id, epoch: r.epoch, token: r.token, leaseUntil: r.lease_until });
    }
  }
  return out;
}

// The board task a job carries, read back from the job's payload.
export function jobBoardTask(db: Database, jid: number): string | null {
  const row = q.qOne(db, "SELECT payload FROM jobs WHERE id=?", [jid]) as { payload: string } | null;
  if (row === null) {
    return null;
  }
  try {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const task = payload["board_task"];
    return typeof task === "string" ? task : null;
  } catch {
    return null;
  }
}

// The claim a live job needs its board writes to carry. Null when the task is
// gone or its claim is over: that is the signal to stop, not to write.
export interface BoardProof {
  taskId: string;
  epoch: number;
  token: string;
}

// A job that holds a board claim, and the proof every board write for it must
// carry. The job's status says what happens when the claim is lost: a running
// job's process is killed, a queued one is dropped, because the work can no
// longer be reported as this machine's.
export interface HeldClaim extends BoardProof {
  jid: number;
  status: string;
}

// Every job that still holds a board claim, queued or running. A task claimed
// but not yet started still holds the board's lease, so it still needs a
// renewal: otherwise the board hands it to another agent while this machine
// still has the work queued.
export function heldClaims(db: Database): HeldClaim[] {
  const rows = q.qAll(
    db,
    "SELECT j.id AS jid, j.status AS status, b.task_id AS task_id, b.epoch AS epoch, b.token AS token, b.state AS bstate " +
      "FROM jobs j JOIN board_tasks b ON b.task_id = json_extract(j.payload, '$.board_task') " +
      "WHERE j.status IN ('queued','running','waiting') AND b.state='claimed'",
    [],
  ) as { jid: number; status: string; task_id: string; epoch: number; token: string; bstate: string }[];
  const out: HeldClaim[] = [];
  for (const r of rows) {
    out.push({ jid: r.jid, status: r.status, taskId: r.task_id, epoch: r.epoch, token: r.token });
  }
  return out;
}

// How many board claims this machine still holds. The bridge claims one task
// at a time and never more than the machine can run, so a busy device does
// not hoard board leases.
export function heldClaimCount(db: Database): number {
  const row = q.qOne(db, "SELECT COUNT(*) AS c FROM board_tasks WHERE state='claimed'", []) as { c: number } | null;
  return row === null ? 0 : row.c;
}

// The board task a settled job still owes a report for, even though its claim
// has already lapsed. The epoch and token still fence the write, so the board
// refuses a stale report.
export function settledProof(db: Database, jid: number): BoardProof | null {
  const row = q.qOne(
    db,
    "SELECT b.task_id AS task_id, b.epoch AS epoch, b.token AS token FROM jobs j " +
      "JOIN board_tasks b ON b.task_id = json_extract(j.payload, '$.board_task') WHERE j.id=?",
    [jid],
  ) as { task_id: string; epoch: number; token: string } | null;
  if (row === null) {
    return null;
  }
  return { taskId: row.task_id, epoch: row.epoch, token: row.token };
}

// A board claim is due a renewal well before its lease runs out, so a slow
// tick or a brief outage does not cost the claim. The board's lease cap is an
// hour and its floor is 30 seconds; renew at a third of the lease, which is
// what coordinate already uses for its own lease heartbeats.
export function renewBeforeS(cfg: BridgeConfig): number {
  return Math.max(5, clampLeaseS(cfg.leaseS) / 3);
}

// Every board write's lease goes through the same clamps the board itself
// enforces, so a mis-set lease is refused before it reaches the network.
export function sanitizedConfig(cfg: BridgeConfig): BridgeConfig {
  return {
    channel: cfg.channel,
    labels: cfg.labels,
    leaseS: clampLeaseS(cfg.leaseS),
    waitS: clampWaitS(cfg.waitS),
    pollS: cfg.pollS,
    cwd: cfg.cwd,
    lane: cfg.lane,
  };
}
