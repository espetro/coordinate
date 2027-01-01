// Queue state machine property tests using fast-check.
// Models the job lifecycle: enqueue -> claim -> (finish | waitOn/release | cancel) -> terminal.
// Verifies invariants: claim ordering, cap limits, lease release, terminal states.

import { test } from "node:test";
import * as assert from "node:assert";
import * as fc from "fast-check";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "koffi";
import "@cutils/sqlite/node-binding";

const MACHINE = "laptop";
const MACHINE_CAP = 3;
const REPO_CAP = 1;
const LEASE_S = 30;

// Fresh DB per property run, with a module cache buster so the env vars are
// re-read at module evaluation time (queue.ts freezes LEASE_S and MACHINE).
async function freshDb(counter: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `coord-prop-${counter}-`));
  process.env["COORDINATE_LEASE_S"] = String(LEASE_S);
  process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
  process.env["COORDINATE_MACHINE"] = MACHINE;
  process.env["COORDINATE_CAP"] = String(MACHINE_CAP);
  process.env["COORDINATE_REPO_CAP"] = String(REPO_CAP);
  process.env["COORDINATE_CONFIG"] = "";
  delete process.env["XDG_CONFIG_HOME"];
  return await import(`../src/queue.ts?prop${counter}`);
}

// A job spec: priority 0-9, run_at offset in seconds (negative is already due),
// maxAttempts 1-5.
const jobSpecArb = fc.record({
  priority: fc.integer({ min: 0, max: 9 }),
  runAtOffset: fc.integer({ min: -3600, max: 3600 }),
  maxAttempts: fc.integer({ min: 1, max: 5 }),
});

// Claim in batches of machineCap and finish exactly what was claimed, so every
// lease is released and the next batch is free to claim. Returns the claim order.
function claimAllInBatches(q: any, db: any, owner: string): number[] {
  const order: number[] = [];
  for (;;) {
    const batch: number[] = [];
    for (let i = 0; i < MACHINE_CAP; i++) {
      const got = q.claim(db, owner);
      if (got === null) break;
      batch.push(got.jid);
      order.push(got.jid);
    }
    if (batch.length === 0) break;
    for (const jid of batch) {
      q.finish(db, jid, owner, "done");
    }
    if (batch.length < MACHINE_CAP) break; // nothing left to claim
  }
  return order;
}

// The claim order the SQL promises: priority DESC, run_at ASC, id ASC.
function expectedOrder(jobs: { jid: number; priority: number; runAt: number }[]): number[] {
  return jobs
    .slice()
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.runAt !== b.runAt) return a.runAt - b.runAt;
      return a.jid - b.jid;
    })
    .map((j) => j.jid);
}

test("claim order: priority DESC then run_at ASC then id ASC", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(jobSpecArb, { minLength: 1, maxLength: 20 }), async (specs) => {
      const q = await freshDb(Date.now());
      const db = q.connect();
      const now = Date.now() / 1000;

      const enqueued: { jid: number; priority: number; runAt: number }[] = [];
      for (const s of specs) {
        const jid = q.enqueue(
          db,
          { cmd: ["true"], cwd: null },
          s.priority,
          s.maxAttempts,
          now + s.runAtOffset,
        );
        enqueued.push({ jid, priority: s.priority, runAt: now + s.runAtOffset });
      }

      const claimed = claimAllInBatches(q, db, "o:1");
      const eligible = enqueued.filter((j) => j.runAt <= now);
      assert.deepEqual(
        claimed,
        expectedOrder(eligible),
        `claim order mismatch: claimed ${claimed.join(",")} vs expected ${expectedOrder(eligible).join(",")}`,
      );
    }),
    { numRuns: 100 },
  );
});

// The machine cap bounds how many jobs run at once, and every finished job
// releases its lease so the next one can claim.
test("machine cap invariant: running jobs never exceed machineCap", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 5, maxLength: 30 }), async (priorities) => {
      const q = await freshDb(Date.now());
      const db = q.connect();
      const now = Date.now() / 1000;

      const jids = priorities.map((p) => q.enqueue(db, { cmd: ["true"], cwd: null }, p, 3, now - 1));

      let running = 0;
      for (const _ of jids) {
        const got = q.claim(db, "o:1");
        assert.notEqual(got, null, "claim should succeed while cap is not exhausted");
        running += 1;
        assert.ok(running <= MACHINE_CAP, `running ${running} exceeds machineCap ${MACHINE_CAP}`);
        q.finish(db, got.jid, "o:1", "done");
        running -= 1;
      }
      assert.equal(q.claim(db, "o:2"), null);
      assert.deepEqual(q.stats(db), { done: jids.length });
    }),
    { numRuns: 50 },
  );
});

// waitOn parks the job and frees its repo lease; release puts it back in the
// queue. The parked job is not claimable while it waits.
test("waitOn parks the job and frees its repo slot; release requeues it", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (n) => {
      const q = await freshDb(Date.now());
      const db = q.connect();
      const now = Date.now() / 1000;

      const jids: number[] = [];
      for (let i = 0; i < n; i++) {
        jids.push(q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/test" }, 0, 3, now - 1));
      }

      const first = q.claim(db, "o:1");
      assert.notEqual(first, null);
      assert.ok(jids.includes(first.jid));

      // waitOn parks the job and frees the repo lease.
      assert.equal(q.waitOn(db, first.jid, "evt"), true);
      const parked = qOne(db, "SELECT status FROM jobs WHERE id=?", [first.jid]) as { status: string } | null;
      assert.equal(parked?.status, "waiting");

      // The repo slot is free again, so the next job with the same repo claims.
      const second = q.claim(db, "o:2");
      assert.notEqual(second, null, "waitOn freed the repo cap");
      assert.ok(jids.includes(second.jid));
      assert.notEqual(second.jid, first.jid, "the parked job must not be claimed");

      // Release wakes the parked job.
      const woken = q.release(db, "evt");
      assert.deepEqual(woken, [first.jid]);
      const requeued = qOne(db, "SELECT status FROM jobs WHERE id=?", [first.jid]) as { status: string } | null;
      assert.equal(requeued?.status, "queued");

      // After the running job finishes, the released job claims again.
      q.finish(db, second.jid, "o:2", "done");
      const reclaimed = q.claim(db, "o:3");
      assert.notEqual(reclaimed, null);
      assert.equal(reclaimed.jid, first.jid);
    }),
    { numRuns: 50 },
  );
});

// Cancel is terminal: a cancelled job is never claimed, and the rest of the
// queue still drains in priority order.
test("cancel is terminal: cancelled job never claimed", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(jobSpecArb, { minLength: 2, maxLength: 10 }), async (specs) => {
      const q = await freshDb(Date.now());
      const db = q.connect();
      const now = Date.now() / 1000;

      const enqueued: { jid: number; priority: number; runAt: number }[] = [];
      for (const s of specs) {
        const jid = q.enqueue(db, { cmd: ["true"], cwd: null }, s.priority, s.maxAttempts, now - 1);
        enqueued.push({ jid, priority: s.priority, runAt: now - 1 });
      }

      const cancelled = enqueued[0].jid;
      assert.equal(q.cancel(db, cancelled), true);

      const claimed = claimAllInBatches(q, db, "o:1");
      assert.ok(!claimed.includes(cancelled), "cancelled job was claimed");

      const remaining = enqueued.filter((j) => j.jid !== cancelled);
      assert.deepEqual(claimed, expectedOrder(remaining));
      assert.deepEqual(q.stats(db), { done: remaining.length, failed: 1 });
    }),
    { numRuns: 50 },
  );
});

// A lease that expires is reaped: the job goes back to queued (attempts
// incremented) and can be claimed again.
test("reap requeues expired lease", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
      const q = await freshDb(Date.now());
      const db = q.connect();
      const now = Date.now() / 1000;

      const jids: number[] = [];
      for (let i = 0; i < n; i++) {
        jids.push(q.enqueue(db, { cmd: ["true"], cwd: null }, 0, 3, now - 1));
      }

      const claimed: number[] = [];
      for (let i = 0; i < Math.min(n, MACHINE_CAP); i++) {
        const got = q.claim(db, "o:1");
        assert.notEqual(got, null);
        claimed.push(got.jid);
      }

      // Expire the leases by rewriting them into the past.
      const past = now - 1;
      for (const jid of claimed) {
        db.prepareRaw("UPDATE jobs SET lease_expires_at=? WHERE id=?").run([past, jid]);
        db.prepareRaw("UPDATE leases SET lease_expires_at=? WHERE owner_id=?").run([past, "job:" + jid]);
      }

      const reaped = q.reap(db);
      assert.deepEqual(reaped.sort(), claimed.slice().sort());

      // Requeued jobs claim again, with the attempts counter incremented.
      const reclaimed: number[] = [];
      for (let i = 0; i < claimed.length; i++) {
        const got = q.claim(db, "o:2");
        assert.notEqual(got, null);
        reclaimed.push(got.jid);
      }
      assert.deepEqual(reclaimed.sort(), claimed.slice().sort());
      const attempts = qOne(db, "SELECT attempts FROM jobs WHERE id=?", [claimed[0]]) as { attempts: number } | null;
      assert.equal(attempts?.attempts, 2, "the reaped attempt counts twice");
    }),
    { numRuns: 30 },
  );
});

// Helper to query a single row.
function qOne(db: any, sql: string, binds: any[]): any {
  return db.prepareRaw(sql).get(binds);
}
