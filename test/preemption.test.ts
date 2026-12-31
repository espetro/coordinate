// Preemption tests: the policy that lets a queued job shed a running one.
//
// The scenario is the one the machine actually hits: a deterministic script
// (a tsc, a crop) holds a slot for a long time, an agent session waits behind
// it, and the agent complains that the lock is stuck. The policy decides
// which side gives way.
//
// What the tests pin down:
//   - a queued job that outranks a running one by more than the margin makes
//     the running one a candidate;
//   - a margin too small does not, so nearly-equal priorities do not kill each
//     other off;
//   - an agent session is never shed for a script;
//   - a preempted job is requeued, not failed, and its attempt counter moves;
//   - a job preempted past its attempts dies instead of looping forever.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "koffi";
import "@cutils/sqlite/node-binding";

async function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-preempt-test-"));
  process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
  process.env["COORDINATE_MACHINE"] = "preempt";
  process.env["COORDINATE_CAP"] = "4";
  process.env["COORDINATE_REPO_CAP"] = "1";
  delete process.env["COORDINATE_CONFIG"];
  const q = await import("../src/queue.ts");
  const db = q.connect();
  return { q, db, dir };
}

// A running job that holds the repo slot, so a queued job in the same repo is
// blocked by it. The repo cap of 1 is what creates the contention.
function enqueueRunning(q, db, priority, repo, kind = "cmd") {
  const jid = q.enqueue(db, { cmd: ["sleep", "1"], cwd: null, repo: repo, slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, priority, 3, null, null, kind);
  q.claim(db, "owner-1");
  return jid;
}

test("a queued job that outranks a running one makes it a candidate", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates, preemptionConfig } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  const running = enqueueRunning(q, db, 10, "/repo/a");
  const queued = q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/a", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 50);

  const candidates = preemptCandidates(db);
  assert.equal(candidates.length, 1, "the running job should be a candidate");
  assert.equal(candidates[0].jid, running);
  assert.equal(candidates[0].forJid, queued);
  assert.equal(candidates[0].forPriority, 50);
  void preemptionConfig();
});

test("the margin keeps nearly-equal priorities from killing each other", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  enqueueRunning(q, db, 40, "/repo/b");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/b", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 45);

  // 45 - 40 = 5, which is below the margin of 10: nothing is shed.
  assert.equal(preemptCandidates(db).length, 0);
});

test("an agent session is never shed for a script", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  enqueueRunning(q, db, 10, "/repo/c", "acp");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/c", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);

  assert.equal(preemptCandidates(db).length, 0, "an agent session holds conversational state a script does not");
});

test("the grace period protects a job that just started", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "3600";

  enqueueRunning(q, db, 10, "/repo/d");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/d", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);

  assert.equal(preemptCandidates(db).length, 0, "a job that just started may be about to finish");
});

test("preemption is off unless it is asked for", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  delete process.env["COORDINATE_PREEMPT"];

  enqueueRunning(q, db, 10, "/repo/e");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/e", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);

  assert.equal(preemptCandidates(db).length, 0);
});

test("a preempted job is requeued, not failed", async () => {
  const { q, db } = await freshDb();
  const jid = enqueueRunning(q, db, 10, "/repo/f");
  const before = q.getJob(db, jid);
  assert.equal(before!.status, "running");

  const ok = q.preemptJob(db, jid, "test");
  assert.equal(ok, true);

  const after = q.getJob(db, jid);
  assert.equal(after!.status, "queued", "the work is delayed, not lost");
  assert.equal(after!.lease_owner, null, "the slot is free");
  assert.equal(q.preemptionCount(db, jid), 1);
});

test("a job preempted past its attempts dies instead of looping", async () => {
  const { q, db } = await freshDb();
  // max_attempts 1: the first claim uses the only attempt.
  const jid = q.enqueue(db, { cmd: ["sleep", "1"], cwd: null, repo: "/repo/g", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 10, 1, null, null, "cmd");
  q.claim(db, "owner-1");
  assert.equal(q.getJob(db, jid)!.status, "running");

  q.preemptJob(db, jid, "test");
  const after = q.getJob(db, jid);
  assert.equal(after!.status, "dead", "a job that keeps losing its slot must not loop forever");
  assert.match(String(after!.outcome), /preempted too many times/);
});

test("raising a queued job's priority moves it to the front", async () => {
  const { q, db } = await freshDb();
  const low = q.enqueue(db, { cmd: ["echo", "low"], cwd: null, repo: null, slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 1);
  q.enqueue(db, { cmd: ["echo", "high"], cwd: null, repo: null, slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 99);
  const claimed = q.claim(db, "owner-1");
  assert.equal(claimed!.jid !== low, true, "the higher priority job is claimed first");

  const ok = q.setPriority(db, low, 200);
  assert.equal(ok, true);
  assert.equal(q.getJob(db, low)!.priority, 200);
});

// --- the bugs the first cut had -------------------------------------------
//
// These tests pin the behaviors the initial implementation got wrong. Each
// one failed against the first cut and passes now.

test("the grace period measures elapsed wall time, not charged runtime", async () => {
  // runtime_used_s only advances when the job is charged (finish, park,
  // cancel). A long-running job therefore has runtime_used_s = 0 for its
  // whole life, so a grace check on runtime_used_s alone would protect it
  // forever. Elapsed = now - claim_at is the wall-clock truth.
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "5";

  const running = enqueueRunning(q, db, 10, "/repo/grace");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/grace", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);

  // runtime_used_s is still 0 (never charged), and claim_at is now, so the
  // job is inside its grace period.
  assert.equal(q.getJob(db, running)!.runtime_used_s, 0);
  assert.equal(preemptCandidates(db).length, 0, "a fresh job is inside its grace period");

  // Backdate claim_at to 120s ago, without charging any runtime: the job has
  // now been running for two minutes, so the grace period has elapsed even
  // though runtime_used_s is still 0.
  q.qRun(db, "UPDATE jobs SET claim_at=? WHERE id=?", [Date.now() / 1000 - 120, running]);
  const cands = preemptCandidates(db);
  assert.equal(cands.length, 1, "elapsed time, not charged runtime, expires the grace period");
  assert.equal(cands[0].jid, running);
  assert.ok(cands[0].elapsedS >= 119, "the candidate carries its elapsed time");
});

test("candidate order sheds the lowest priority, then the longest running", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "0";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  // Three jobs running, each holding a different repo (repo cap 1), plus one
  // high-priority waiter per repo.
  const low = enqueueRunning(q, db, 1, "/repo/order-low");
  const mid = enqueueRunning(q, db, 50, "/repo/order-mid");
  const high = enqueueRunning(q, db, 80, "/repo/order-high");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/order-low", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 100);
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/order-mid", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 100);
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/order-high", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 100);

  // 'mid' has been running longer than 'low': backdate its claim.
  q.qRun(db, "UPDATE jobs SET claim_at=? WHERE id=?", [Date.now() / 1000 - 600, mid]);
  q.qRun(db, "UPDATE jobs SET claim_at=? WHERE id=?", [Date.now() / 1000 - 60, low]);

  const cands = preemptCandidates(db);
  assert.equal(cands.length, 3);
  assert.equal(cands[0].jid, low, "the lowest priority is shed first");
  assert.equal(cands[1].jid, mid, "then the middle priority");
  assert.equal(cands[2].jid, high, "the highest priority is shed last");
});

test("one candidate per demanded slot, not every holder of that slot", async () => {
  // If two running jobs both hold the demanded key, the first implementation
  // would shed both. The daemon only sheds one per key, and the candidate
  // list is what tells it which ones to request, so the request loop is the
  // gate: the first candidate wins the key and the rest are skipped.
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "0";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  // Two jobs both hold the machine key (machine cap 4), plus one waiter.
  const first = enqueueRunning(q, db, 1, "/repo/shared-1");
  const second = enqueueRunning(q, db, 2, "/repo/shared-2");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: null, slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 100);

  const cands = preemptCandidates(db);
  // Both hold the machine key and both are candidates for the waiter.
  assert.equal(cands.length, 2, "the policy sees both holders as possible");
  const machineKey = "machine:preempt";
  const claimed = new Set<string>();
  const requested: number[] = [];
  for (const cand of cands) {
    if (claimed.has(cand.key)) continue;
    claimed.add(cand.key);
    requested.push(cand.jid);
    assert.equal(cand.key, machineKey);
  }
  assert.equal(requested.length, 1, "only one holder is shed for one demand");
  assert.equal(requested[0], first, "and it is the lowest priority one");
  void second;
});

test("a service job is protected from preemption by default", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";
  delete process.env["COORDINATE_PREEMPT_SERVICES"];

  const svc = enqueueRunning(q, db, 10, "/repo/svc", "service");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/svc", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);
  assert.equal(preemptCandidates(db).length, 0, "a service is long-lived; killing it is not a re-run");

  // Opting in makes it sheddable, like an ACP session with PREEMPT_AGENTS.
  const cands = preemptCandidates(db, { allowServices: true });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].jid, svc);
});

test("a service job can be shed when explicitly allowed by the environment", async () => {
  const { q, db } = await freshDb();
  const { preemptCandidates } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "10";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";
  process.env["COORDINATE_PREEMPT_SERVICES"] = "1";
  try {
    enqueueRunning(q, db, 10, "/repo/svc-env", "service");
    q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/svc-env", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);
    assert.equal(preemptCandidates(db).length, 1);
  } finally {
    delete process.env["COORDINATE_PREEMPT_SERVICES"];
  }
});

test("a waiting job's waiting_on key is demand too", async () => {
  // A job parked at the heavy-spawn boundary is 'waiting', not 'queued', and
  // its waiting_on column already names the exact slot it needs. Ignoring it
  // would make the policy blind to the jobs that are closest to running.
  const { q, db } = await freshDb();
  const { preemptCandidates, slotDemand } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_MARGIN"] = "0";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  const running = enqueueRunning(q, db, 10, "/repo/parked");
  const parked = q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/parked", slots: null, session: null, lane: null, agent: null, prompt: null, registry: null }, 90);
  assert.equal(q.waitOn(db, parked, "tool:tsc:/repo/parked"), true);

  const demand = slotDemand(db);
  const d = demand.find((d) => d.key === "tool:tsc:/repo/parked");
  assert.ok(d !== undefined, "the waiting job's key is demand");
  assert.equal(d.queuedJid, parked);
  assert.equal(d.source, "waiting");

  // The running job does not hold the tool key (it never spawned), so no
  // candidate for that key. The parked job's only demand is the tool key.
  const cands = preemptCandidates(db);
  const keys = new Set(cands.map((c) => c.key));
  assert.ok(!keys.has("repo:/repo/parked"), "waiting job's repo key is no longer demanded");
  void running;
});

test("requestPreempt marks the job without requeueing it", async () => {
  // The two-phase split is the no-double-execution guarantee: phase 1 must
  // leave the job running with its lease held, so the claim loop cannot pick
  // the job up again while the old process is still alive.
  const { q, db } = await freshDb();
  const jid = enqueueRunning(q, db, 10, "/repo/two-phase");
  const before = q.getJob(db, jid)!;
  const leaseOwner = before.lease_owner;
  assert.equal(leaseOwner !== null, true);

  assert.equal(q.requestPreempt(db, jid, "test request"), true);
  assert.equal(q.preemptRequested(db, jid), true);

  const after = q.getJob(db, jid)!;
  assert.equal(after.status, "running", "phase 1 must not requeue");
  assert.equal(after.lease_owner, leaseOwner, "and must not release the lease");
  assert.equal(after.claim_at, before.claim_at);
  assert.equal(after.preempt_reason, "test request");

  // A second request is a no-op: the daemon already knows.
  assert.equal(q.requestPreempt(db, jid, "duplicate"), false);
  assert.equal(q.getJob(db, jid)!.preempt_reason, "test request");

  // pendingPreempts lists exactly this job.
  const pending = q.pendingPreempts(db);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, jid);
  assert.equal(pending[0].preempt_reason, "test request");

  // Phase 2 commits: the job goes back to the queue with its counters moved.
  assert.equal(q.preemptJob(db, jid, "test request"), true);
  const done = q.getJob(db, jid)!;
  assert.equal(done.status, "queued");
  assert.equal(done.lease_owner, null);
  assert.equal(done.preempt_requested, 0);
  assert.equal(done.preempt_reason, null);
  assert.equal(q.preemptionCount(db, jid), 1);
  assert.equal(q.pendingPreempts(db).length, 0);
});

test("preemption events are emitted for both phases", async () => {
  const { q, db } = await freshDb();
  const jid = enqueueRunning(q, db, 10, "/repo/events");
  q.requestPreempt(db, jid, "why");
  q.preemptJob(db, jid, "why");
  const events = q.qAll(db, "SELECT kind FROM events WHERE job_id=? ORDER BY id", [jid]) as { kind: string }[];
  const kinds = events.map((e) => e.kind);
  assert.ok(kinds.includes("preempt_requested"), "the request is observable");
  assert.ok(kinds.includes("preempted"), "the commit is observable");
  assert.ok(kinds.indexOf("preempt_requested") < kinds.indexOf("preempted"), "request precedes commit");
});

test("a foreign (coordinate run) holder is reported, not killed", async () => {
  // The daemon did not start a `coordinate run` seat, so the policy never
  // kills it. But the operator needs to see it: it is often the very process
  // the complaint is about.
  const { q, db } = await freshDb();
  const { foreignHolders } = await import("../src/preemption.ts");
  process.env["COORDINATE_PREEMPT"] = "1";
  process.env["COORDINATE_PREEMPT_GRACE_S"] = "0";

  const key = "tool:tsc:/repo/foreign";
  const grant = q.acquireLease(db, key, "pid:" + process.pid, 1);
  assert.ok(grant !== null, "the foreign seat holds the key");
  q.enqueue(db, { cmd: ["echo"], cwd: null, repo: "/repo/foreign", slots: ["tool:tsc:/repo/foreign"], session: null, lane: null, agent: null, prompt: null, registry: null }, 90);

  const holders = foreignHolders(db);
  assert.equal(holders.length, 1, "the seat is reported as blocking the demand");
  assert.equal(holders[0].ownerId, "pid:" + process.pid);
  assert.equal(holders[0].pid, process.pid);
  assert.equal(holders[0].key, key);
  // And no candidate: a pid: owner is not a job and must never be killed.
  const { preemptCandidates } = await import("../src/preemption.ts");
  assert.equal(preemptCandidates(db).length, 0);
  q.releaseLease(db, grant);
});

test("preemptableJobs and preemptionCount agree with the job row", async () => {
  const { q, db } = await freshDb();
  const jid = enqueueRunning(q, db, 10, "/repo/introspect");
  const rows = q.preemptableJobs(db, 50);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, jid);
  assert.equal(rows[0].kind, "cmd");
  assert.equal(rows[0].priority, 10);
  assert.equal(q.preemptionCount(db, jid), 0);
  // A higher-priority running job is not below the caller's priority.
  assert.equal(q.preemptableJobs(db, 5).length, 0);
  assert.equal(q.jobPriority(db, jid), 10);
});
