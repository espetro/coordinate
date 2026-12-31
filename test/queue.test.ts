// Queue core tests under node --test. Each test gets its own temp DB.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "koffi";
import "@cutils/sqlite/node-binding";

let counter = 0;

async function freshDb() {
  counter += 1;
  process.env["COORDINATE_LEASE_S"] = "30";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-ts-test-"));
  process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
  process.env["COORDINATE_MACHINE"] = "bench";
  process.env["COORDINATE_CAP"] = "3";
  process.env["COORDINATE_REPO_CAP"] = "1";
  delete process.env["COORDINATE_CONFIG"];
  return await import("../src/queue.ts");
}

test("enqueue + claim respects priority and run_at order", async () => {
  const q = await freshDb();
  const db = q.connect();
  const a = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const b = q.enqueue(db, { cmd: ["true"], cwd: null }, 9);
  const c = q.enqueue(db, { cmd: ["true"], cwd: null }, 5);
  const got1 = q.claim(db, "o:1");
  assert.equal(got1 === null ? -1 : got1.jid, b);
  const got2 = q.claim(db, "o:1");
  assert.equal(got2 === null ? -1 : got2.jid, c);
  const got3 = q.claim(db, "o:1");
  assert.equal(got3 === null ? -1 : got3.jid, a);
  const got4 = q.claim(db, "o:1");
  assert.equal(got4, null);
});

test("equal priorities run FIFO in submission order", async () => {
  const q = await freshDb();
  const db = q.connect();
  const a = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const b = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const c = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const order = [];
  for (;;) {
    const got = q.claim(db, "o:1");
    if (got === null) break;
    order.push(got.jid);
  }
  assert.deepEqual(order, [a, b, c]);
});

test("a future run_at holds the job back, a due run_at is claimable", async () => {
  const q = await freshDb();
  const db = q.connect();
  const now = Date.now() / 1000;
  const future = q.enqueue(db, { cmd: ["true"], cwd: null }, 0, 3, now + 3600);
  const due = q.enqueue(db, { cmd: ["true"], cwd: null }, 0, 3, now - 1);
  const got = q.claim(db, "o:1");
  assert.equal(got === null ? -1 : got.jid, due, "the due job claims, the future one waits");
  assert.equal(q.claim(db, "o:2"), null, "the future job is not claimable yet");
  assert.equal(future > 0, true);
});

test("machine cap blocks claims", async () => {
  const q = await freshDb();
  process.env["COORDINATE_CAP"] = "1";
  const db = q.connect();
  q.enqueue(db, { cmd: ["true"], cwd: null });
  assert.notEqual(q.claim(db, "o:1"), null);
  q.enqueue(db, { cmd: ["true"], cwd: null });
  assert.equal(q.claim(db, "o:2"), null);
  process.env["COORDINATE_CAP"] = "3";
});

test("repo cap: one repo at a time", async () => {
  const q = await freshDb();
  const db = q.connect();
  q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/shared-repo" });
  q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/shared-repo" });
  q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/other-repo" });
  assert.notEqual(q.claim(db, "o:1"), null);
  const second = q.claim(db, "o:1");
  assert.notEqual(second, null);
  // second claim must be the OTHER repo (repo cap 1)
  assert.equal(second !== null ? second.payload.repo : "", "/tmp/other-repo");
  assert.equal(q.claim(db, "o:1"), null);
});

test("wait-on frees slots, release requeues", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/wr" });
  assert.notEqual(q.claim(db, "o:1"), null);
  assert.equal(q.waitOn(db, jid, "evt"), true);
  assert.equal(q.claim(db, "o:2"), null); // slot freed... but job is waiting, nothing queued
  const woken = q.release(db, "evt");
  assert.deepEqual(woken, [jid]);
  assert.notEqual(q.claim(db, "o:3"), null);
});

test("wait-on a running job loses its lease (heartbeat fails)", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null });
  q.claim(db, "o:1");
  q.waitOn(db, jid, "evt");
  assert.equal(q.heartbeat(db, jid, "o:1"), false);
});

test("cancel a queued job", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null });
  assert.equal(q.cancel(db, jid), true);
  assert.deepEqual(q.stats(db), { failed: 1 });
  assert.equal(q.cancel(db, jid), false); // terminal already
});

test("finish records status and drops leases", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/fr" });
  q.claim(db, "o:1");
  const event = q.finish(db, jid, "o:1", "done");
  assert.equal(event, null); // no tool slot
  assert.deepEqual(q.stats(db), { done: 1 });
  const j2 = q.enqueue(db, { cmd: ["true"], cwd: null, repo: "/tmp/fr" });
  assert.notEqual(q.claim(db, "o:2"), null); // repo slot free again
  assert.equal(j2 > 0, true);
});

test("reap requeues expired lease until max attempts", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null }, 0, 1);
  q.claim(db, "o:1");
  // expire the lease by rewriting it into the past (LEASE_S is fixed at import time)
  db.prepareRaw("UPDATE jobs SET lease_expires_at=? WHERE id=?").run([Date.now() / 1000 - 1, jid]);
  db.prepareRaw("UPDATE concurrency_slots SET lease_expires_at=? WHERE job_id=?").run([Date.now() / 1000 - 1, jid]);
  const reaped = q.reap(db);
  assert.deepEqual(reaped, [jid]);
  assert.deepEqual(q.stats(db), { dead: 1 });
});

test("status --self reads COORDINATE_JOB_ID", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null });
  process.env["COORDINATE_JOB_ID"] = String(jid);
  const job = q.getJob(db, Number(process.env["COORDINATE_JOB_ID"]));
  assert.notEqual(job, null);
  assert.equal(job !== null ? job.id : -1, jid);
  delete process.env["COORDINATE_JOB_ID"];
});

test("schema matches the Python queue.py tables", async () => {
  const q = await freshDb();
  const db = q.connect();
  // name -> [type, notnull, dflt_value], verbatim from queue.py SCHEMA (4e371ef)
  const expect = {
    id: ["INTEGER", 0, null],
    kind: ["TEXT", 1, "'cmd'"],
    payload: ["TEXT", 1, null],
    status: ["TEXT", 1, "'queued'"],
    priority: ["INTEGER", 1, "0"],
    run_at: ["REAL", 1, null],
    lease_owner: ["TEXT", 0, null],
    lease_expires_at: ["REAL", 0, null],
    waiting_on: ["TEXT", 0, null],
    attempts: ["INTEGER", 1, "0"],
    max_attempts: ["INTEGER", 1, "3"],
    created_at: ["REAL", 1, null],
    max_runtime_s: ["REAL", 0, null],
    runtime_used_s: ["REAL", 1, "0"],
    deadline_at: ["REAL", 0, null],
    claim_at: ["REAL", 0, null],
    outcome: ["TEXT", 0, null],
    pgid: ["INTEGER", 0, null],
    pidfile: ["TEXT", 0, null],
    preemptions: ["INTEGER", 1, "0"],
    preempt_requested: ["INTEGER", 1, "0"],
    preempt_reason: ["TEXT", 0, null],
  };
  const cols = db.prepareRaw('SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info(\'jobs\')').all([]) as any[];
  const got = {};
  for (const c of cols) {
    got[c.name] = [c.type, c.nn, c.d];
  }
  assert.deepEqual(Object.keys(got).sort(), Object.keys(expect).sort());
  for (const name of Object.keys(expect)) {
    assert.deepEqual(got[name], expect[name], `column ${name}: got ${JSON.stringify(got[name])}, want ${JSON.stringify(expect[name])}`);
  }
  const ddl = (db.prepareRaw("SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'").get([]) as any).sql;
  assert.match(ddl, /CHECK\(status IN \('queued','running','waiting','done','failed','dead','timed_out'\)\)/);
});

test("events: enqueue/claim/finish emit transitions", async () => {
  const q = await freshDb();
  const db = q.connect();
  const jid = q.enqueue(db, { cmd: ["true"], cwd: null });
  const c1 = q.claim(db, "o:1");
  q.finish(db, c1.jid, "o:1", "done");
  const rows = db.prepareRaw("SELECT id,ts,job_id,kind,data FROM events ORDER BY id").all([]) as any[];
  const kinds = rows.map((r) => r.kind);
  assert.deepEqual(kinds, ["enqueued", "claimed", "done"]);
  assert.equal(Number(rows[0].job_id), jid);
  assert.deepEqual(JSON.parse(rows[0].data), { kind: "cmd" });
  q.cancel(db, q.enqueue(db, { cmd: ["true"], cwd: null }));
  const all = db.prepareRaw("SELECT kind FROM events ORDER BY id").all([]) as any[];
  assert.equal(all[all.length - 1].kind, "cancelled");
});

// ---- priority aging ([scheduler] aging) --------------------------------------------------

async function agingDb(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-aging-test-"));
  process.env["COORDINATE_LEASE_S"] = "30";
  process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
  process.env["COORDINATE_MACHINE"] = "aging";
  process.env["COORDINATE_CAP"] = "3";
  process.env["COORDINATE_REPO_CAP"] = "1";
  process.env["XDG_CONFIG_HOME"] = path.join(dir, "cfg");
  fs.mkdirSync(path.join(dir, "cfg", "coordinate"), { recursive: true });
  process.env["COORDINATE_CONFIG"] = path.join(dir, "cfg", "coordinate", "config.toml");
  fs.writeFileSync(path.join(dir, "cfg", "coordinate", "config.toml"), config);
  // config.ts caches nothing, but each import must be a fresh module graph
  return await import("../src/queue.ts?aging" + (counter += 1));
}

test("aging off: claim order is byte-identical priority DESC (default config)", async () => {
  const q = await agingDb("");
  const db = q.connect();
  const a = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const b = q.enqueue(db, { cmd: ["true"], cwd: null }, 9);
  assert.equal(q.claim(db, "o").jid, b, "higher priority still wins with aging off");
  assert.equal(q.claim(db, "o").jid, a);
});

test("aging linear: an aged priority-0 job claims before a fresh priority-9", async () => {
  // period 30m and ceiling 12: 6h of age floors to 12 boosts, 12 > 9, so low wins
  const q = await agingDb('[scheduler]\naging = "linear"\naging_period = "30m"\naging_ceiling = 12\n');
  const db = q.connect();
  const low = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const high = q.enqueue(db, { cmd: ["true"], cwd: null }, 9);
  db.prepareRaw("UPDATE jobs SET created_at = created_at - ? WHERE id=?").run([6 * 3600, low]);
  assert.equal(q.claim(db, "o").jid, low, "boost min(12, 12) = 12 must beat priority 9");
  assert.equal(q.claim(db, "o").jid, high);
});

test("aging linear: ceiling respected", async () => {
  const q = await agingDb('[scheduler]\naging = "linear"\naging_period = "1h"\naging_ceiling = 3\n');
  const db = q.connect();
  const low = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const high = q.enqueue(db, { cmd: ["true"], cwd: null }, 4);
  db.prepareRaw("UPDATE jobs SET created_at = created_at - ? WHERE id=?").run([100 * 3600, low]);
  assert.equal(q.claim(db, "o").jid, high, "boost capped at ceiling 3 must not beat priority 4");
  assert.equal(q.claim(db, "o").jid, low);
});

test("aging linear: period respected (less than one period = no boost)", async () => {
  const q = await agingDb('[scheduler]\naging = "linear"\naging_period = "1h"\naging_ceiling = 5\n');
  const db = q.connect();
  const low = q.enqueue(db, { cmd: ["true"], cwd: null }, 0);
  const high = q.enqueue(db, { cmd: ["true"], cwd: null }, 1);
  db.prepareRaw("UPDATE jobs SET created_at = created_at - ? WHERE id=?").run([1800, low]);
  assert.equal(q.claim(db, "o").jid, high, "half a period floors to boost 0");
});

test("[scheduler] invalid aging value rejected at enqueue", async () => {
  const { ConfigError } = await import("../src/config.ts");
  const q = await agingDb('[scheduler]\naging = "crazy"\n');
  const db = q.connect();
  let verr = null;
  try {
    q.cfgValidate();
  } catch (e) {
    verr = e;
  }
  assert.ok(verr instanceof ConfigError, "invalid aging must throw ConfigError");
  assert.match(String(verr), /:\d+.*scheduler\.aging/);
});

test("[scheduler] malformed aging_period rejected with file:line", async () => {
  const { ConfigError } = await import("../src/config.ts");
  const q = await agingDb('[scheduler]\naging = "linear"\naging_period = "xs"\n');
  let verr = null;
  try {
    q.cfgValidate();
  } catch (e) {
    verr = e;
  }
  assert.ok(verr instanceof ConfigError, "bad duration must throw ConfigError");
  assert.match(String(verr), /:\d+.*scheduler\.aging_period/);
});

test("[scheduler] negative aging_ceiling rejected with file:line", async () => {
  const { ConfigError } = await import("../src/config.ts");
  const q = await agingDb('[scheduler]\naging_ceiling = -1\n');
  let verr = null;
  try {
    q.cfgValidate();
  } catch (e) {
    verr = e;
  }
  assert.ok(verr instanceof ConfigError, "negative ceiling must throw ConfigError");
  assert.match(String(verr), /:\d+.*scheduler\.aging_ceiling/);
});
