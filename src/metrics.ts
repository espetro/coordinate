// How much work the queue is carrying: counts and timings over a window, read
// from the jobs, events, leases and spawn_audit tables. Nothing is sampled or
// sent anywhere, and history only reaches as far back as retention keeps it.

import type { BindValue, Database } from "@cutils/sqlite";
import * as q from "./queue.ts";

export interface Count {
  name: string;
  count: number;
}

export interface Dist {
  count: number;
  total_s: number;
  p50_s: number | null;
  p95_s: number | null;
}

export interface RunCounts {
  started: number;
  refused: number;
  held_s: number;
}

export interface NowMetrics {
  daemon_pid: number | null;
  running: number;
  queued: number;
  waiting: number;
  machine_cap: number;
  machine_used: number;
  seats_active: number;
}

export interface JobMetrics {
  enqueued: number;
  done: number;
  failed: number;
  timed_out: number;
  dead: number;
  cancelled: number;
  success_rate: number | null;
  requeued: number;
  parked: number;
  woken: number;
  by_kind: Count[];
}

export interface AcpMetrics {
  sessions: number;
  resumed: number;
  permissions_allowed: number;
  permissions_rejected: number;
  agents: Count[];
}

export interface MessageMetrics {
  sent: number;
  acked: number;
  foreign_reads: number;
}

export interface DriftMetrics {
  reports: number;
  latest_unseated: number;
}

export interface Metrics {
  v: number;
  window_s: number | null;
  from: number | null;
  to: number;
  history_from: number | null;
  now: NowMetrics;
  jobs: JobMetrics;
  run_time: Dist;
  queue_wait: Dist;
  seats: RunCounts;
  tool_runs: RunCounts;
  acp: AcpMetrics;
  messages: MessageMetrics;
  tools: Count[];
  drift: DriftMetrics;
  repos: Count[];
}

interface Num {
  n: number | null;
}

const ENDED = "('done','failed','dead','timed_out','cancelled')";

function num(db: Database, sql: string, binds: BindValue[]): number {
  const row = q.qOne(db, sql, binds) as Num | null;
  return row === null || row.n === null ? 0 : row.n;
}

function counts(db: Database, sql: string, binds: BindValue[]): Count[] {
  const out: Count[] = [];
  for (const r of q.qAll(db, sql, binds) as { name: string | null; count: number }[]) {
    out.push({ name: r.name === null ? "(none)" : r.name, count: r.count });
  }
  return out;
}

function events(db: Database, kind: string, from: number): number {
  return num(db, "SELECT COUNT(*) AS n FROM events WHERE kind=? AND ts>=?", [kind, from]);
}

// Nearest-rank percentiles over values sorted ascending.
function dist(db: Database, sql: string, binds: BindValue[]): Dist {
  const values: number[] = [];
  let total = 0;
  for (const r of q.qAll(db, sql, binds) as Num[]) {
    const v = r.n === null || r.n < 0 ? 0 : r.n;
    values.push(v);
    total = total + v;
  }
  const at = (p: number): number | null =>
    values.length === 0 ? null : values[Math.max(0, Math.ceil(p * values.length) - 1)];
  return { count: values.length, total_s: total, p50_s: at(0.5), p95_s: at(0.95) };
}

// `coordinate run` grants: a machine key is a seat held by an outside session,
// any other key is a guarded tool run.
function runs(db: Database, from: number, now: number, match: string): RunCounts {
  const where = " AND json_extract(data,'$.key') " + match + " 'machine:%'";
  const ended = num(
    db,
    "SELECT SUM(json_extract(data,'$.duration_s')) AS n FROM events WHERE kind='run_ended' AND ts>=?" + where,
    [from],
  );
  const live = num(
    db,
    "SELECT SUM(? - MAX(acquired_at, ?)) AS n FROM leases WHERE owner_id LIKE 'pid:%' AND lease_expires_at>=? AND key " +
      match +
      " 'machine:%'",
    [now, from, now],
  );
  return {
    started: num(db, "SELECT COUNT(*) AS n FROM events WHERE kind='run_started' AND ts>=?" + where, [from]),
    refused: num(db, "SELECT COUNT(*) AS n FROM events WHERE kind='run_refused' AND ts>=?" + where, [from]),
    held_s: ended + live,
  };
}

export function collectMetrics(db: Database, windowS: number | null): Metrics {
  const now = Date.now() / 1000;
  const from = windowS === null ? 0 : now - windowS;
  // one read transaction would be tidier; the figures are a snapshot either way
  const stats = q.stats(db);
  const status = (s: string): number => (stats[s] === undefined ? 0 : stats[s]);
  const done = events(db, "done", from);
  const failed = events(db, "failed", from);
  const timedOut = events(db, "timed_out", from);
  const dead = events(db, "dead", from);
  const finished = done + failed + timedOut + dead;
  const history = q.qOne(db, "SELECT MIN(ts) AS n FROM events", []) as Num | null;
  const latest = q.qOne(
    db,
    "SELECT json_array_length(data,'$.unseated') AS n FROM events WHERE kind='session_drift' AND ts>=? ORDER BY id DESC LIMIT 1",
    [from],
  ) as Num | null;
  const decision = (d: string): number =>
    num(db, "SELECT COUNT(*) AS n FROM events WHERE kind='permission' AND ts>=? AND json_extract(data,'$.decision')=?", [
      from,
      d,
    ]);
  return {
    v: 1,
    window_s: windowS,
    from: windowS === null ? null : from,
    to: now,
    history_from: history === null ? null : history.n,
    now: {
      daemon_pid: q.liveDaemonPid(db),
      running: status("running"),
      queued: status("queued"),
      waiting: status("waiting"),
      machine_cap: q.machineCap(db),
      machine_used: q.leaseUsedCost(db, "machine:" + q.MACHINE),
      seats_active: num(
        db,
        "SELECT COUNT(*) AS n FROM leases WHERE owner_id LIKE 'pid:%' AND key LIKE 'machine:%' AND lease_expires_at>=?",
        [now],
      ),
    },
    jobs: {
      enqueued: events(db, "enqueued", from),
      done: done,
      failed: failed,
      timed_out: timedOut,
      dead: dead,
      cancelled: events(db, "cancelled", from),
      success_rate: finished === 0 ? null : done / finished,
      requeued: events(db, "requeued", from),
      parked: events(db, "parked", from),
      woken: events(db, "woken", from),
      by_kind: counts(db, "SELECT kind AS name, COUNT(*) AS count FROM jobs WHERE created_at>=? GROUP BY kind ORDER BY count DESC, name", [from]),
    },
    run_time: dist(
      db,
      "SELECT runtime_used_s AS n FROM jobs WHERE attempts>0 AND status IN ('done','failed','dead','timed_out') AND id IN " +
        "(SELECT job_id FROM events WHERE ts>=? AND kind IN " + ENDED + ") ORDER BY runtime_used_s",
      [from],
    ),
    // first start only: a retry or a parked job waits for other reasons
    queue_wait: dist(
      db,
      "SELECT e.ts - MAX(j.created_at, j.run_at) AS n FROM events e JOIN jobs j ON j.id=e.job_id " +
        "WHERE e.kind='claimed' AND e.ts>=? AND NOT EXISTS " +
        "(SELECT 1 FROM events p WHERE p.job_id=e.job_id AND p.id<e.id AND p.kind IN ('claimed','parked')) ORDER BY n",
      [from],
    ),
    seats: runs(db, from, now, "LIKE"),
    tool_runs: runs(db, from, now, "NOT LIKE"),
    acp: {
      sessions: events(db, "acp_session", from),
      resumed: num(db, "SELECT COUNT(*) AS n FROM events WHERE kind='acp_session' AND ts>=? AND json_extract(data,'$.resumed')=1", [from]),
      permissions_allowed: decision("allowed"),
      permissions_rejected: decision("rejected"),
      agents: counts(
        db,
        "SELECT json_extract(data,'$.agent') AS name, COUNT(*) AS count FROM events WHERE kind='acp_session' AND ts>=? GROUP BY name ORDER BY count DESC, name",
        [from],
      ),
    },
    messages: {
      sent: events(db, "message_sent", from),
      acked: events(db, "message_acked", from),
      foreign_reads: events(db, "inbox_read_foreign", from),
    },
    tools: counts(db, "SELECT tool_class AS name, COUNT(*) AS count FROM spawn_audit WHERE ts>=? GROUP BY name ORDER BY count DESC, name", [from]),
    drift: {
      reports: events(db, "session_drift", from),
      latest_unseated: latest === null || latest.n === null ? 0 : latest.n,
    },
    repos: counts(
      db,
      "SELECT COALESCE(NULLIF(json_extract(payload,'$.repo'),''), json_extract(payload,'$.cwd')) AS name, COUNT(*) AS count " +
        "FROM jobs WHERE created_at>=? GROUP BY name ORDER BY count DESC, name LIMIT 5",
      [from],
    ),
  };
}

export function formatSeconds(seconds: number): string {
  if (seconds < 10) {
    return String(Math.round(seconds * 10) / 10) + "s";
  }
  const s = Math.round(seconds);
  if (s < 60) {
    return String(s) + "s";
  }
  if (s < 3600) {
    return String(Math.floor(s / 60)) + "m" + String(s % 60) + "s";
  }
  if (s < 86400) {
    return String(Math.floor(s / 3600)) + "h" + String(Math.floor((s % 3600) / 60)) + "m";
  }
  return String(Math.floor(s / 86400)) + "d" + String(Math.floor((s % 86400) / 3600)) + "h";
}

function list(items: Count[]): string {
  const out: string[] = [];
  for (const c of items) {
    out.push(c.name + " " + String(c.count));
  }
  return out.join(", ");
}

function percentiles(d: Dist): string {
  if (d.p50_s === null || d.p95_s === null) {
    return "no samples";
  }
  return "p50 " + formatSeconds(d.p50_s) + ", p95 " + formatSeconds(d.p95_s);
}

// The human report. Sections with nothing to say are left out.
export function renderMetrics(m: Metrics, window: string): string {
  const lines: string[] = [];
  const add = (label: string, text: string): void => {
    lines.push(label.padEnd(10) + text);
  };
  const since = m.history_from === null ? "no history yet" : "history since " + new Date(m.history_from * 1000).toISOString().slice(0, 16) + "Z";
  lines.push("coordinate, " + (window === "all" ? "all history" : "last " + window) + " (" + since + ")");
  const n = m.now;
  add(
    "now",
    String(n.running) + " running, " + String(n.queued) + " queued, " + String(n.waiting) + " parked, " +
      String(n.machine_used) + "/" + String(n.machine_cap) + " machine slots in use (" + String(n.seats_active) + " seats), " +
      (n.daemon_pid === null ? "NO DAEMON" : "daemon pid " + String(n.daemon_pid)),
  );
  const j = m.jobs;
  add(
    "jobs",
    String(j.enqueued) + " enqueued, " + String(j.done) + " done, " + String(j.failed) + " failed, " + String(j.timed_out) +
      " timed out, " + String(j.dead) + " dead, " + String(j.cancelled) + " cancelled" +
      (j.success_rate === null ? "" : " (" + String(Math.round(j.success_rate * 100)) + "% success)"),
  );
  if (j.requeued + j.parked + j.woken > 0) {
    add("", String(j.requeued) + " requeued, " + String(j.parked) + " parked, " + String(j.woken) + " woken by mail");
  }
  if (m.run_time.count > 0) {
    add("run time", formatSeconds(m.run_time.total_s) + " total, " + percentiles(m.run_time));
  }
  if (m.queue_wait.count > 0) {
    add("wait", percentiles(m.queue_wait) + " (" + String(m.queue_wait.count) + " first starts)");
  }
  if (m.seats.started + m.seats.refused > 0 || m.seats.held_s > 0) {
    add("seats", String(m.seats.started) + " granted, " + String(m.seats.refused) + " refused, " + formatSeconds(m.seats.held_s) + " held");
  }
  if (m.tool_runs.started + m.tool_runs.refused > 0) {
    add("tool runs", String(m.tool_runs.started) + " granted, " + String(m.tool_runs.refused) + " refused, " + formatSeconds(m.tool_runs.held_s) + " held");
  }
  const a = m.acp;
  if (a.sessions + a.permissions_allowed + a.permissions_rejected > 0) {
    add("agents", String(a.sessions) + " ACP sessions (" + list(a.agents) + "), " + String(a.resumed) + " resumed");
    if (a.permissions_allowed + a.permissions_rejected > 0) {
      add("", "permissions: " + String(a.permissions_allowed) + " allowed, " + String(a.permissions_rejected) + " rejected");
    }
  }
  if (m.messages.sent + m.messages.foreign_reads > 0) {
    add("messages", String(m.messages.sent) + " sent, " + String(m.messages.acked) + " acked, " + String(m.messages.foreign_reads) + " foreign reads");
  }
  if (m.tools.length > 0) {
    add("tools", list(m.tools));
  }
  if (m.drift.reports > 0) {
    add("drift", String(m.drift.reports) + " reports, " + String(m.drift.latest_unseated) + " unseated sessions in the latest (see `coordinate audit`)");
  }
  if (m.repos.length > 0) {
    add("repos", list(m.repos));
  }
  return lines.join("\n") + "\n";
}
