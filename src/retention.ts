// Bounded storage: the queue is state with a TTL, not an archive. Finished jobs
// and everything hanging off them are deleted once nothing has happened to them
// for the retention period ([retention] ttl, default 30 days).
//
// Two rows are always kept. The newest job, because job ids are max(id)+1 and
// deleting it would hand its id to the next job. The newest event, because event
// ids are the cursor `events --since` and the forwarder resume from. Events
// above the forwarder cursor file are kept too, so a forwarder that was down
// longer than the retention period still receives them.

import * as fs from "node:fs";
import * as path from "node:path";
import type { BindValue, Database } from "@cutils/sqlite";
import * as q from "./queue.ts";
import { defaultCursorPath } from "./forwarder.ts";

export const PRUNE_BATCH = 500;
export const PRUNE_INTERVAL_S = 3600;

export interface PruneCounts {
  jobs: number;
  events: number;
  log_files: number;
  messages: number;
  waits: number;
  spawn_audit: number;
}

interface PathRow {
  stdout_path: string | null;
  stderr_path: string | null;
}

const LOG_NAME = /^(\d+)-\d+\.(stdout|stderr)\.log$/;

// Events the forwarder has not passed yet. With no cursor file there is no
// forwarder to protect, so nothing is held back.
function forwardFloor(): number {
  try {
    const n = Number(fs.readFileSync(defaultCursorPath(), "utf8").trim());
    return Number.isFinite(n) ? Math.floor(n) : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function del(db: Database, sql: string, binds: BindValue[]): number {
  return Number(q.qRun(db, sql, binds).changes);
}

// Delete up to `limit` expired jobs (-1 for all) inside the caller's
// transaction. Log paths are collected so the files go only after the commit.
function pruneJobs(db: Database, cutoff: number, limit: number, counts: PruneCounts, files: string[]): number {
  const rows = q.qAll(
    db,
    "SELECT id FROM jobs WHERE status IN ('done','failed','dead','timed_out') AND id < (SELECT MAX(id) FROM jobs) " +
      "AND COALESCE((SELECT MAX(ts) FROM events WHERE events.job_id=jobs.id), created_at) < ? ORDER BY id LIMIT ?",
    [cutoff, limit],
  ) as { id: number }[];
  for (const row of rows) {
    const owner = "job:" + String(row.id);
    for (const l of q.qAll(db, "SELECT stdout_path, stderr_path FROM job_logs WHERE job_id=?", [row.id]) as PathRow[]) {
      if (l.stdout_path !== null) {
        files.push(l.stdout_path);
      }
      if (l.stderr_path !== null) {
        files.push(l.stderr_path);
      }
    }
    del(db, "DELETE FROM job_logs WHERE job_id=?", [row.id]);
    del(db, "DELETE FROM concurrency_slots WHERE job_id=?", [row.id]);
    del(db, "DELETE FROM leases WHERE owner_id=?", [owner]);
    del(db, "DELETE FROM entities WHERE id=?", [owner]);
    counts.messages = counts.messages + del(db, "DELETE FROM mailbox WHERE owner_id=?", [owner]);
    counts.waits = counts.waits + del(db, "DELETE FROM waits WHERE owner_id=?", [owner]);
    counts.events = counts.events + del(db, "DELETE FROM events WHERE job_id=? AND id <= ? AND id < (SELECT MAX(id) FROM events)", [row.id, forwardFloor()]);
    counts.jobs = counts.jobs + del(db, "DELETE FROM jobs WHERE id=?", [row.id]);
  }
  return rows.length;
}

// Rows that no surviving job owns: seat and lease events, dead letters,
// finished waits and the spawn audit.
function pruneRest(db: Database, cutoff: number, counts: PruneCounts): void {
  counts.events =
    counts.events +
    del(
      db,
      "DELETE FROM events WHERE ts<? AND (job_id IS NULL OR job_id NOT IN (SELECT id FROM jobs)) AND id <= ? AND id < (SELECT MAX(id) FROM events)",
      [cutoff, forwardFloor()],
    );
  counts.messages = counts.messages + del(db, "DELETE FROM mailbox WHERE state='dead' AND created_at<?", [cutoff]);
  counts.waits =
    counts.waits +
    del(
      db,
      "DELETE FROM waits WHERE state<>'queued' AND enqueued_at<? AND (grant_id IS NULL OR grant_id NOT IN (SELECT grant_id FROM leases))",
      [cutoff],
    );
  counts.spawn_audit = counts.spawn_audit + del(db, "DELETE FROM spawn_audit WHERE ts<?", [cutoff]);
}

// Only files that look like job logs, directly inside the log directory.
function removeLog(dir: string, file: string, dryRun: boolean): number {
  const p = path.resolve(file);
  if (path.dirname(p) !== dir || !LOG_NAME.test(path.basename(p))) {
    return 0;
  }
  try {
    if (!fs.existsSync(p)) {
      return 0;
    }
    if (!dryRun) {
      fs.unlinkSync(p);
    }
    return 1;
  } catch {
    return 0;
  }
}

// Old log files whose job row is already gone.
function orphanLogs(db: Database, cutoff: number): string[] {
  const dir = path.resolve(q.logsDir());
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const m = LOG_NAME.exec(name);
    if (m === null) {
      continue;
    }
    if (q.getJob(db, Number(name.split("-")[0])) !== null) {
      continue;
    }
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).mtimeMs / 1000 < cutoff) {
        out.push(p);
      }
    } catch {
      // removed meanwhile
    }
  }
  return out;
}

// Delete everything older than `cutoff` (epoch seconds). A dry run does the same
// deletes in a transaction it rolls back, so the counts are exact.
export function prune(db: Database, cutoff: number, dryRun: boolean): PruneCounts {
  const counts: PruneCounts = { jobs: 0, events: 0, log_files: 0, messages: 0, waits: 0, spawn_audit: 0 };
  const dir = path.resolve(q.logsDir());
  if (dryRun) {
    const files: string[] = [];
    const tx = q.writeTx(db);
    try {
      pruneJobs(db, cutoff, -1, counts, files);
      pruneRest(db, cutoff, counts);
    } finally {
      tx.rollback();
    }
    for (const f of files) {
      counts.log_files = counts.log_files + removeLog(dir, f, true);
    }
    for (const f of orphanLogs(db, cutoff)) {
      counts.log_files = counts.log_files + removeLog(dir, f, true);
    }
    return counts;
  }
  // short batches, so a large backlog never holds the write lock for long
  for (;;) {
    const files: string[] = [];
    const tx = q.writeTx(db);
    const n = pruneJobs(db, cutoff, PRUNE_BATCH, counts, files);
    tx.commit();
    for (const f of files) {
      counts.log_files = counts.log_files + removeLog(dir, f, false);
    }
    if (n < PRUNE_BATCH) {
      break;
    }
  }
  const tx = q.writeTx(db);
  pruneRest(db, cutoff, counts);
  tx.commit();
  for (const f of orphanLogs(db, cutoff)) {
    counts.log_files = counts.log_files + removeLog(dir, f, false);
  }
  return counts;
}

export function prunedAnything(c: PruneCounts): boolean {
  return c.jobs + c.events + c.log_files + c.messages + c.waits + c.spawn_audit > 0;
}
