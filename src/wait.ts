// `coordinate wait` and `enqueue --follow`: block until a job ends, copying its
// captured output through. This makes a queued job usable like a foreground
// command, which is what an agent delegating work needs.

import * as fs from "node:fs";
import { Database } from "@cutils/sqlite";
import * as q from "./queue.ts";

// A daemon refreshes its heartbeat every loop tick; a minute without one means
// nothing is going to claim the job.
export const DAEMON_GONE_S = 60;
export const EXIT_WAIT_TIMEOUT = 124;

export function daemonWarning(db: Database): string | null {
  const ts = q.daemonHeartbeatTs(db);
  if (ts !== null && Date.now() / 1000 - ts < DAEMON_GONE_S) {
    return null;
  }
  return "coordinate: no daemon is running, so jobs stay queued; start one with `coordinate service install` or `coordinate daemon`";
}

function terminal(status: string): boolean {
  return status === "done" || status === "failed" || status === "dead" || status === "timed_out";
}

class Tail {
  path: string | null = null;
  offset = 0;

  follow(p: string | null): void {
    if (p !== this.path) {
      this.path = p;
      this.offset = 0;
    }
  }

  read(): string {
    const p = this.path;
    if (p === null) {
      return "";
    }
    try {
      const size = fs.statSync(p).size;
      if (size <= this.offset) {
        return "";
      }
      const fd = fs.openSync(p, "r");
      try {
        const buf = Buffer.alloc(size - this.offset);
        const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
        this.offset = this.offset + n;
        return buf.slice(0, n).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return "";
    }
  }
}

// Returns the exit code: 0 when the job is done, 1 when it ended any other way,
// EXIT_WAIT_TIMEOUT when timeoutS passed first (the job keeps running).
export async function waitForJob(db: Database, jid: number, timeoutS: number | null): Promise<number> {
  const started = Date.now() / 1000;
  const out = new Tail();
  const err = new Tail();
  let warned = false;
  let parked = false;
  // an agent reply often ends mid-line; the status line starts on its own
  let midLine = false;
  for (;;) {
    // status first, then output: a job that is terminal here has written all of it
    const job = q.getJob(db, jid);
    if (job === null) {
      process.stderr.write("no job " + String(jid) + "\n");
      return 1;
    }
    const rows = q.logRows(db, jid);
    if (rows.length > 0) {
      const last = rows[rows.length - 1];
      out.follow(last.stdout_path);
      err.follow(last.stderr_path);
      const o = out.read();
      if (o !== "") {
        process.stdout.write(o);
        midLine = !o.endsWith("\n");
      }
      const e = err.read();
      if (e !== "") {
        process.stderr.write(e);
      }
    }
    if (terminal(job.status)) {
      const why = job.outcome === null || job.outcome === "" ? "" : " (" + job.outcome + ")";
      if (midLine) {
        process.stderr.write("\n");
      }
      process.stderr.write("coordinate: job " + String(jid) + " " + job.status + why + "\n");
      return job.status === "done" ? 0 : 1;
    }
    if (job.status === "waiting" && !parked) {
      parked = true;
      process.stderr.write("coordinate: job " + String(jid) + " is parked on " + String(job.waiting_on) + "\n");
    }
    if (job.status === "queued" && !warned && Date.now() / 1000 - started > 2) {
      const w = daemonWarning(db);
      if (w !== null) {
        process.stderr.write(w + "\n");
        warned = true;
      }
    }
    if (timeoutS !== null && Date.now() / 1000 - started >= timeoutS) {
      const w = job.status === "queued" && !warned ? daemonWarning(db) : null;
      if (w !== null) {
        process.stderr.write(w + "\n");
      }
      process.stderr.write("coordinate: job " + String(jid) + " is still " + job.status + "; stopped waiting\n");
      return EXIT_WAIT_TIMEOUT;
    }
    await new Promise<void>((res) => setTimeout(res, 200));
  }
}
