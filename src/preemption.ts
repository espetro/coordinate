// Preemption policy: decide which running job may be shed so a waiting job
// can take its slot.
//
// The problem this solves: coordinate holds two kinds of work at once. Agent
// sessions (long, adaptive, interactive) and deterministic scripts (a tsc, a
// crop, a render). A script that holds a slot for forty minutes starves the
// agents behind it, and the symptom an agent reports is "tsc is holding the
// lock". The queue can see the demand, but only a policy can decide that the
// script is worth less than the agent waiting behind it.
//
// Three rules make the decision safe:
//
//   1. Agents are never preempted by scripts. An agent session is a person
//      watching; killing one loses conversational state that cannot be
//      reconstructed. A script can always be re-run.
//
//   2. A preempted job is requeued, not failed. Its attempt counter carries
//      over, so a job that keeps losing its slot eventually dies instead of
//      looping forever. The work is not lost, only delayed.
//
//   3. The margin must be real. Two jobs with nearly equal priorities must not
//      kill each other in a loop, so the waiting job has to outrank the
//      running one by a configured margin before anything is shed.
//
// The policy is off by default. Turning it on is a deliberate act, because
// automatic preemption trades a known cost (the work in flight) for an
// unknown one (the work that starts next).

import { Database } from "@cutils/sqlite";
import * as q from "./queue.ts";
import { argv0Of, matchToolClass, projectKey, toolSlotKey, which } from "./toolclass.ts";

// How the preemption policy is configured.
export interface PreemptionConfig {
  /** Whether the daemon sheds running work at all. */
  enabled: boolean;
  /** How often the daemon looks for a job to shed, in seconds. */
  pollS: number;
  /**
   * How much higher the waiting job's priority must be than the running
   * job's before the running one is shed. A margin of 0 means "any strictly
   * higher priority wins"; a margin of 10 means the difference has to be
   * at least 10.
   */
  margin: number;
  /**
   * How long a running job must have been running before it may be shed.
   * A grace period stops a job that is about to finish from being killed for
   * nothing.
   */
  graceS: number;
  /**
   * Whether an agent session may be preempted. Off by default: an agent
   * session holds conversational state that a script does not.
   */
  allowAgents: boolean;
  /**
   * Whether service-like workloads may be preempted. Off by default: service
   * jobs are long-lived and restart semantics differ from deterministic scripts.
   */
  allowServices: boolean;
}

// The default policy: off, with the other values chosen so that turning it on
// with just `enabled = true` is already a sane policy.
export const DEFAULT_PREEMPTION: PreemptionConfig = {
  enabled: false,
  pollS: 5,
  margin: 10,
  graceS: 60,
  allowAgents: false,
  allowServices: false,
};

// The config comes from the environment, so a shell can point one daemon at a
// policy without a config file. The names are read through the same env()
// helper the rest of the CLI uses, which prefixes them with COORDINATE_.
function envNum(name: string, fallback: number): number {
  const raw = process.env["COORDINATE_" + name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function preemptionConfig(): PreemptionConfig {
  const enabledRaw = process.env["COORDINATE_PREEMPT"];
  const enabled = enabledRaw !== undefined && (enabledRaw === "1" || enabledRaw.toLowerCase() === "on" || enabledRaw.toLowerCase() === "true");
  return {
    enabled: enabled,
    pollS: Math.max(1, envNum("PREEMPT_POLL_S", DEFAULT_PREEMPTION.pollS)),
    margin: envNum("PREEMPT_MARGIN", DEFAULT_PREEMPTION.margin),
    graceS: Math.max(0, envNum("PREEMPT_GRACE_S", DEFAULT_PREEMPTION.graceS)),
    allowAgents: process.env["COORDINATE_PREEMPT_AGENTS"] === "1",
    allowServices: process.env["COORDINATE_PREEMPT_SERVICES"] === "1",
  };
}

export function preemptionEnabled(): boolean {
  return preemptionConfig().enabled;
}

// A waiting job that wants a slot it does not have, with the highest
// priority claimant per slot key. The demand comes from both queued jobs
// (which need their slot keys) and waiting jobs (which already declared
// the key via waiting_on).
export interface SlotDemand {
  key: string;
  queuedJid: number;
  queuedPriority: number;
  source: "queued" | "waiting";
}

// The queued and waiting jobs that want a slot they do not have, with the
// highest priority claimant per slot key.
export function slotDemand(db: Database): SlotDemand[] {
  const now = Date.now() / 1000;
  const best = new Map<string, { jid: number; priority: number; source: "queued" | "waiting" }>();

  // Queued jobs: derive their slot keys from the payload.
  const queued = q.qAll(db, "SELECT id, priority, payload, kind FROM jobs WHERE status='queued' AND run_at<=?", [now]) as {
    id: number;
    priority: number;
    payload: string;
    kind: string;
  }[];
  for (const job of queued) {
    let payload: q.Payload;
    try {
      payload = JSON.parse(job.payload) as q.Payload;
    } catch {
      continue;
    }
    for (const key of q.slotKeys(payload)) {
      const cur = best.get(key);
      if (cur === undefined || job.priority > cur.priority) {
        best.set(key, { jid: job.id, priority: job.priority, source: "queued" });
      }
    }
    // Tool-class keys: the daemon resolves these at spawn time. For a queued
    // job we can approximate by matching its argv0 to a tool class.
    const argv0 = argv0Of(job.kind, payload);
    if (argv0 !== null) {
      const resolved = which(argv0);
      const m = matchToolClass(resolved === null ? argv0 : resolved);
      if (m !== null) {
        const proj = projectKey(payload.cwd);
        const key = toolSlotKey(m.cls, proj);
        const cur = best.get(key);
        if (cur === undefined || job.priority > cur.priority) {
          best.set(key, { jid: job.id, priority: job.priority, source: "queued" });
        }
      }
    }
  }

  // Waiting jobs: they already declared the key via waiting_on.
  const waiting = q.qAll(db, "SELECT id, priority, waiting_on FROM jobs WHERE status='waiting' AND run_at<=?", [now]) as {
    id: number;
    priority: number;
    waiting_on: string | null;
  }[];
  for (const job of waiting) {
    if (job.waiting_on === null) continue;
    const cur = best.get(job.waiting_on);
    if (cur === undefined || job.priority > cur.priority) {
      best.set(job.waiting_on, { jid: job.id, priority: job.priority, source: "waiting" });
    }
  }

  const out: SlotDemand[] = [];
  for (const [key, v] of best) {
    out.push({ key: key, queuedJid: v.jid, queuedPriority: v.priority, source: v.source });
  }
  return out;
}

// A running job that may be shed, and the job that wants its slot.
export interface PreemptCandidate {
  /** The running job to shed. */
  jid: number;
  /** The kind of the running job (cmd, acp, service, etc.). */
  kind: string;
  /** The running job's priority. */
  priority: number;
  /** The process group to kill, so the requeue never doubles up. */
  pgid: number | null;
  /** The queued job that outranks it. */
  forJid: number;
  /** The waiting job's priority. */
  forPriority: number;
  /** The slot key this running job holds that the waiting job wants. */
  key: string;
  /** How long the running job has been running, in seconds (elapsed). */
  elapsedS: number;
}

// A lease held by a foreign (non-job) owner, e.g. a `coordinate run` seat.
export interface ForeignHolder {
  ownerId: string;
  pid: number;
  key: string;
  cost: number;
  acquiredAt: number;
  elapsedS: number;
  forJid: number;
  forPriority: number;
}

// Whether a job kind is protected from preemption by default.
function protectedKind(kind: string, cfg: PreemptionConfig): boolean {
  if (kind === "acp") return !cfg.allowAgents;
  if (kind === "service") return !cfg.allowServices;
  // Future kinds are protected by default; only "cmd" is shed by default.
  return kind !== "cmd";
}

// The running jobs that may be shed, given the current demand.
export function preemptCandidates(db: Database, cfgOverride?: Partial<PreemptionConfig>): PreemptCandidate[] {
  const cfg = { ...preemptionConfig(), ...cfgOverride };
  if (!cfg.enabled) {
    return [];
  }
  const demand = slotDemand(db);
  if (demand.length === 0) {
    return [];
  }
  const now = Date.now() / 1000;
  const running = q.qAll(
    db,
    "SELECT id, kind, priority, pgid, claim_at, runtime_used_s FROM jobs WHERE status='running'",
    [],
  ) as { id: number; kind: string; priority: number; pgid: number | null; claim_at: number | null; runtime_used_s: number }[];
  const out: PreemptCandidate[] = [];
  for (const r of running) {
    if (protectedKind(r.kind, cfg)) {
      continue;
    }
    // Elapsed time: prefer now - claim_at, fall back to runtime_used_s.
    const elapsed = r.claim_at !== null ? now - r.claim_at : r.runtime_used_s;
    if (elapsed < cfg.graceS) {
      // Too young: it may be about to finish, and killing it would waste the
      // work it already did.
      continue;
    }
    // Find the best demand this running job satisfies: it must hold a lease
    // on the demanded key.
    let best: SlotDemand | null = null;
    for (const d of demand) {
      if (!holdsSlot(db, r.id, d.key)) {
        continue;
      }
      if (d.queuedPriority - r.priority > cfg.margin) {
        if (best === null || d.queuedPriority > best.queuedPriority) {
          best = d;
        }
      }
    }
    if (best !== null) {
      out.push({ jid: r.id, kind: r.kind, priority: r.priority, pgid: r.pgid, forJid: best.queuedJid, forPriority: best.queuedPriority, key: best.key, elapsedS: elapsed });
    }
  }
  // Shed the least valuable work first: lowest priority, then longest running
  // (the one that has held the slot the longest and frees the most).
  out.sort((a, b) => a.priority - b.priority || b.elapsedS - a.elapsedS);
  return out;
}

// Foreign (pid:) lease holders on keys that have demand. These are not killed
// automatically (the daemon didn't start them), but the operator can see them
// and the daemon can send a cooperative stop request to the `coordinate run`
// wrapper that owns them.
export function foreignHolders(db: Database, cfgOverride?: Partial<PreemptionConfig>): ForeignHolder[] {
  const cfg = { ...preemptionConfig(), ...cfgOverride };
  const demand = slotDemand(db);
  if (demand.length === 0) {
    return [];
  }
  const now = Date.now() / 1000;
  const keys = demand.map((d) => d.key);
  const placeholders = keys.map(() => "?").join(",");
  const holders = q.qAll(
    db,
    `SELECT grant_id, key, owner_id, cost, acquired_at FROM leases WHERE key IN (${placeholders}) AND owner_id LIKE 'pid:%'`,
    keys,
  ) as { grant_id: string; key: string; owner_id: string; cost: number; acquired_at: number }[];
  const out: ForeignHolder[] = [];
  for (const h of holders) {
    const pid = Number(h.owner_id.slice(4));
    if (!Number.isFinite(pid) || pid <= 1) continue;
    // Find the demand this holder blocks.
    const d = demand.find((d) => d.key === h.key);
    if (!d) continue;
    const elapsed = now - h.acquired_at;
    if (elapsed < cfg.graceS) continue;
    // Protected? Foreign holders are always protected from automatic kill.
    // The operator may request a cooperative stop.
    out.push({ ownerId: h.owner_id, pid, key: h.key, cost: h.cost, acquiredAt: h.acquired_at, elapsedS: elapsed, forJid: d.queuedJid, forPriority: d.queuedPriority });
  }
  return out;
}

// Whether a running job holds a slot key.
function holdsSlot(db: Database, jid: number, key: string): boolean {
  const row = q.qOne(db, "SELECT COUNT(*) AS c FROM leases WHERE owner_id=? AND key=?", ["job:" + jid, key]) as { c: number } | null;
  return row !== null && row.c > 0;
}