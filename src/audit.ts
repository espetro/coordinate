// coordinate audit: classify every resident agent process as queued, seated,
// unseated-t3 or ad-hoc, from structured state only (process group, ancestry,
// lease rows), never from output parsing (seats-audit-design.md section 5).
//
// Why structural and not environment-based: on macOS a process's environment
// is not readable from another process. `ps -E`, `ps eww` and
// KERN_PROCARGS2 all truncate or omit the env of a process you did not spawn
// (measured 2026-11-29 on this host), so an env-only audit would report every
// session as ad-hoc on macOS. What the OS does expose is the process group
// and the parent chain, and that is enough:
//
//   queued      the process group belongs to a running coordinate job
//   seated      an ancestor holds a coordinate lease (the wrapper's owner pid)
//   unseated-t3 an ancestor is a T3 runtime process, and no lease covers it
//   ad-hoc      none of the above
//
// A parked job keeps its row but gives up its lease, so a parked session shows
// as parked rather than queued: the classification follows the seat, not the
// job row.
//
// Platform: macOS and Linux through `ps`. Windows is out of scope for v1 and
// reports nothing.

import * as cp from "node:child_process";

export type AuditClass = "queued" | "seated" | "parked" | "unseated-t3" | "ad-hoc";

export interface AuditRow {
  pid: number;
  ppid: number;
  pgid: number;
  argv0: string;
  cls: AuditClass;
  jobId: number | null;
  leaseOwner: string | null;
  leaseKey: string | null;
  detail: string;
}

// Agent-like binaries the audit looks for. Matched on the basename of argv0,
// never on the full command line: matching prose was the failure mode of the
// shell guard (delegate-task-enforcement.md section 3).
const AGENT_NAMES: Record<string, boolean> = {
  claude: true,
  codex: true,
  devin: true,
  maki: true,
  opencode: true,
  gemini: true,
  droid: true,
  copilot: true,
  grok: true,
  amp: true,
  hermes: true,
  qwen: true,
  kimi: true,
  "cursor-agent": true,
  agy: true,
  aider: true,
  goose: true,
  "opencode-pty": true,
};

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  argv0: string;
}

export function isAgent(argv0: string): boolean {
  const base = argv0.split("/").pop() || argv0;
  return AGENT_NAMES[base] === true;
}

// A T3 runtime process: the server or one of its bridges. Anything below one
// of these is a T3 session, whether the user typed the thread or an agent
// spawned it through delegate_task.
export function isT3Runtime(argv0: string): boolean {
  if (argv0.includes("/.t3/")) {
    return true;
  }
  const base = argv0.split("/").pop() || argv0;
  return base === "t3" || base === "t3.exe";
}

// Snapshot the process table: pid, ppid, pgid and the executable path.
export function listProcs(): ProcInfo[] {
  if (process.platform === "win32") {
    return [];
  }
  try {
    const out = cp.execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,comm="], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const rows: ProcInfo[] = [];
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
      if (m === null) {
        continue;
      }
      const argv0 = m[4].trim();
      rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), argv0 });
    }
    return rows;
  } catch {
    return [];
  }
}

// The ancestry chain from pid up to the root, nearest first.
export function ancestry(pids: Map<number, ProcInfo>, pid: number): number[] {
  const chain: number[] = [];
  let cur = pid;
  for (;;) {
    chain.push(cur);
    const info = pids.get(cur);
    if (info === undefined || info.ppid <= 1) {
      break;
    }
    cur = info.ppid;
  }
  return chain;
}

export interface AuditInput {
  procs: ProcInfo[];
  // Live lease rows: owner_id ("pid:<pid>" for a run lease) and key.
  leaseOwners: { owner: string; key: string }[];
  // Running jobs with their recorded process group id (the detached child pid).
  runningJobs: { jid: number; pgid: number | null }[];
  // Parked jobs with their recorded process group id.
  parkedJobs: { jid: number; pgid: number | null }[];
  nowPid: number;
}

export function classify(input: AuditInput): AuditRow[] {
  const pids = new Map<number, ProcInfo>();
  for (const p of input.procs) {
    pids.set(p.pid, p);
  }
  // Seat owners, by pid.
  const seatByPid = new Map<number, string>();
  for (const l of input.leaseOwners) {
    const m = l.owner.match(/^pid:(\d+)$/);
    if (m !== null) {
      seatByPid.set(Number(m[1]), l.key);
    }
  }
  // Job process groups: running first, parked separately.
  const runningByPgid = new Map<number, number>();
  for (const j of input.runningJobs) {
    if (j.pgid !== null && j.pgid > 1) {
      runningByPgid.set(j.pgid, j.jid);
    }
  }
  const parkedByPgid = new Map<number, number>();
  for (const j of input.parkedJobs) {
    if (j.pgid !== null && j.pgid > 1) {
      parkedByPgid.set(j.pgid, j.jid);
    }
  }

  const rows: AuditRow[] = [];
  for (const p of input.procs) {
    if (!isAgent(p.argv0) || p.pid === input.nowPid) {
      continue;
    }
    const chain = ancestry(pids, p.pid);
    let cls: AuditClass;
    let jobId: number | null = null;
    let leaseOwner: string | null = null;
    let leaseKey: string | null = null;
    let detail = "";

    const seatPid = chain.find((pid) => seatByPid.has(pid));
    const runningJid = runningByPgid.get(p.pgid);
    const parkedJid = parkedByPgid.get(p.pgid);

    if (seatPid !== undefined) {
      // A lease holder outranks the job rows: the wrapper is the seat, and it
      // is what makes the session admitted.
      cls = "seated";
      leaseOwner = "pid:" + String(seatPid);
      leaseKey = seatByPid.get(seatPid) || "";
      jobId = runningJid !== undefined ? runningJid : parkedJid !== undefined ? parkedJid : null;
      detail = "seat " + leaseKey;
    } else if (runningJid !== undefined) {
      cls = "queued";
      jobId = runningJid;
      detail = "job " + String(runningJid);
    } else if (parkedJid !== undefined) {
      cls = "parked";
      jobId = parkedJid;
      detail = "job " + String(parkedJid) + " parked";
    } else if (chain.some((pid) => {
      const info = pids.get(pid);
      return info !== undefined && isT3Runtime(info.argv0);
    })) {
      cls = "unseated-t3";
      detail = "below a T3 runtime, no lease";
    } else {
      cls = "ad-hoc";
      detail = "no job, no seat, no T3 parent";
    }
    rows.push({ pid: p.pid, ppid: p.ppid, pgid: p.pgid, argv0: p.argv0, cls, jobId, leaseOwner, leaseKey, detail });
  }
  return rows;
}

// Counts per class, for the summary line and the drift delta.
export function summarize(rows: AuditRow[]): Record<string, number> {
  const out: Record<string, number> = { queued: 0, seated: 0, parked: 0, "unseated-t3": 0, "ad-hoc": 0 };
  for (const r of rows) {
    out[r.cls] = (out[r.cls] || 0) + 1;
  }
  return out;
}

// The rows that count as drift: sessions nobody admitted.
export function driftRows(rows: AuditRow[]): AuditRow[] {
  return rows.filter((r) => r.cls === "unseated-t3" || r.cls === "ad-hoc");
}
