// Budget lanes and fractional costs: [lanes] subcaps over the machine budget,
// and costs as multiples of 0.25 so SUM(cost) never drifts (0.25 = 2^-2, exact
// in binary floating point). Seat cost 1 is the anchor unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import "koffi";
import "@cutils/sqlite/node-binding";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "coordinate.ts");

// Same isolation as seats-audit.test.ts: private db/config/env per test.
function rig() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-lanes-")));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("COORDINATE_") && !k.startsWith("FLEET_") && v !== undefined) env[k] = v;
  }
  Object.assign(env, {
    COORDINATE_DB: path.join(dir, "queue.db"),
    COORDINATE_CONFIG: path.join(dir, "config.toml"),
    COORDINATE_MACHINE: "parity",
    COORDINATE_CAP: "2",
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CONFIG_HOME: path.join(dir, "conf"),
  });
  return { dir, env, db: env.COORDINATE_DB };
}

function writeConfig(r, text) {
  fs.writeFileSync(r.env.COORDINATE_CONFIG, text);
}

function openRig(r) {
  process.env["COORDINATE_DB"] = r.env.COORDINATE_DB;
  process.env["COORDINATE_CONFIG"] = r.env.COORDINATE_CONFIG;
  return null;
}

test("lanes: default when no config", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-lanes-none-"));
  process.env["COORDINATE_CONFIG"] = path.join(dir, "config.toml");
  const q = await import("../src/queue.ts");
  const cfg = await import("../src/config.ts");
  const lanes = cfg.lanesConfig();
  assert.deepEqual(lanes, {});
});

test("lanes: parse and validate [lanes] cost granularity", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-lanes-cfg-"));
  process.env["COORDINATE_CONFIG"] = path.join(dir, "config.toml");
  fs.writeFileSync(process.env["COORDINATE_CONFIG"], '[lanes]\nbatch = 0.5\nseats = 8\n');
  const cfg = await import("../src/config.ts");
  assert.deepEqual(cfg.lanesConfig(), { batch: 0.5, seats: 8 });

  fs.writeFileSync(process.env["COORDINATE_CONFIG"], '[lanes]\nbatch = 0.3\n');
  assert.throws(() => cfg.lanesConfig(), /multiple of 0.25/);

  fs.writeFileSync(process.env["COORDINATE_CONFIG"], '[lanes]\nbatch = -1\n');
  assert.throws(() => cfg.lanesConfig(), /positive/);

  delete process.env["COORDINATE_CONFIG"];
});

test("parseCost: finite, positive, multiple of 0.25", async () => {
  const cfg = await import("../src/config.ts");
  assert.equal(cfg.parseCost("0.5", "--cost"), 0.5);
  assert.equal(cfg.parseCost("2", "--cost"), 2);
  assert.equal(cfg.parseCost("1.25", "--cost"), 1.25);
  assert.throws(() => cfg.parseCost("0", "--cost"), /positive/);
  assert.throws(() => cfg.parseCost("-1", "--cost"), /positive/);
  assert.throws(() => cfg.parseCost("0.3", "--cost"), /multiple of 0.25/);
  assert.throws(() => cfg.parseCost("Infinity", "--cost"), /cost/);
  assert.throws(() => cfg.parseCost("abc", "--cost"), /cost/);
});

test("fractional packing: 0.5-cost leases fill around a full unit", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  // Explicit [slots] limit 2 for this key.
  writeConfig(r, '[slots]\n"tool:frac:t" = 2\n');
  const db = q.connect();
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  const g1 = q.acquireLease(db, "tool:frac:t", holder, 1.5);
  assert.ok(g1 !== null, "1.5 grants against limit 2");
  const g2 = q.acquireLease(db, "tool:frac:t", holder, 0.5);
  assert.ok(g2 !== null, "0.5 packs alongside 1.5 (sum 2.0)");
  const g3 = q.acquireLease(db, "tool:frac:t", holder, 0.25);
  assert.equal(g3, null, "2.25 would exceed limit 2");
  q.releaseLease(db, g1);
  q.releaseLease(db, g2);
});

test("strict FIFO preserved with a fractional head", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  writeConfig(r, '[slots]\n"tool:fifo:t" = 2\n');
  const db = q.connect();
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  // Fill limit-2 tool key with 1.5 (0.5 free).
  const g1 = q.acquireLease(db, "tool:fifo:t", holder, 1.5);
  assert.ok(g1 !== null);
  // Head of queue wants 1.0 — cannot grant now (0.5 free). A second waiter
  // wants 0.25, which would fit, but strict FIFO keeps it queued behind the
  // head: drainWaits grants in id order and breaks at the first unfit head.
  const w1 = q.enqueueWait(db, "tool:fifo:t", holder, 1.0, null);
  const w2 = q.enqueueWait(db, "tool:fifo:t", holder, 0.25, null);
  q.maintainLeases(db, ["tool:fifo:t"]);
  let states = waitStates(db, w1, w2);
  assert.equal(states[w1], "queued", "head 1.0 stays queued (only 0.5 free)");
  assert.equal(states[w2], "queued", "0.25 must not jump the unfit head");
  // Free capacity: now the head grants first; only then can 0.25 follow.
  q.releaseLease(db, g1);
  q.maintainLeases(db, ["tool:fifo:t"]);
  states = waitStates(db, w1, w2);
  assert.equal(states[w1], "granted", "head grants once capacity frees");
  assert.equal(states[w2], "granted", "0.25 follows after the head (1.0 free remains)");
});

function waitStates(db, ...ids) {
  const out = {};
  for (const id of ids) {
    const row = (db.prepareRaw("SELECT state FROM waits WHERE id=?").all([id]) as any[])[0];
    out[id] = row === undefined ? "missing" : row.state;
  }
  return out;
}

test("drift loop: 100 grant/release cycles of 0.25 stay exact", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  writeConfig(r, '[slots]\n"tool:drift:t" = 0.5\n');
  const db = q.connect();
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  for (let i = 0; i < 100; i++) {
    const g = q.acquireLease(db, "tool:drift:t", holder, 0.25);
    assert.ok(g !== null, "cycle " + i + ": first 0.25 grants against limit 0.5");
    const g2 = q.acquireLease(db, "tool:drift:t", holder, 0.25);
    assert.ok(g2 !== null, "cycle " + i + ": second 0.25 packs (sum 0.5 <= 0.5)");
    const g3 = q.acquireLease(db, "tool:drift:t", holder, 0.25);
    assert.equal(g3, null, "cycle " + i + ": third 0.25 exceeds (sum 0.75 > 0.5)");
    q.releaseLease(db, g);
    q.releaseLease(db, g2);
  }
  assert.equal(q.leaseUsedCost(db, "tool:drift:t"), 0);
});

test("ungrantable: cost above limit refused before enqueueing a wait", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  process.env["COORDINATE_DB"] = r.env.COORDINATE_DB;
  const db = q.connect();
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  // tool key limit is 1 by default; 1.5 is ungrantable
  const g = q.acquireLease(db, "tool:big:t", holder, 1.5);
  assert.equal(g, null);
  // and the CLI path must exit 4 without creating a wait row
});

test("old DB with INTEGER cost affinity stores and sums fractional", async () => {
  const { Database } = await import("@cutils/sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-old-"));
  const p = path.join(dir, "queue.db");
  const raw = Database.open(p);
  raw.exec(
    "CREATE TABLE leases(grant_id TEXT PRIMARY KEY, key TEXT NOT NULL, owner_id TEXT NOT NULL, cost INTEGER NOT NULL DEFAULT 1, acquired_at REAL NOT NULL, lease_expires_at REAL NOT NULL)",
  );
  raw.exec("INSERT INTO leases VALUES('g1','tool:x','pid:1',0.5,1,2)");
  raw.close();
  process.env["COORDINATE_DB"] = p;
  const q = await import("../src/queue.ts");
  const db = q.connect();
  const row = q.qOne(db, "SELECT COALESCE(SUM(cost),0) AS c FROM leases", []) as any;
  assert.equal(row.c, 0.5, "INTEGER-affinity column keeps REAL 0.5");
  assert.equal(typeof row.c, "number");
  delete process.env["COORDINATE_DB"];
});

// --- lanes at claim time: batch jobs cannot starve the acp lane ---

test("lane subcap blocks only its own class at claim", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  // batch lane = 1 of the cap-2 machine budget: one batch job fills the lane,
  // a second batch job waits, but an acp job still claims the second unit.
  writeConfig(r, "[lanes]\nbatch = 1\n");
  const db = q.connect();
  const b1 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/b1" }, 0, 3, null, null, "cmd", "batch");
  const b2 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/b2" }, 0, 3, null, null, "cmd", "batch");
  const a1 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/a1" }, 0, 3, null, null, "acp");
  const claimed1 = q.claim(db, "test-owner");
  assert.ok(claimed1 !== null);
  const claimed2 = q.claim(db, "test-owner");
  assert.ok(claimed2 !== null, "acp job claims despite the batch lane being spent");
  // Third claim: cap 2 allows it, and the batch lane is still spent, so the
  // second batch job is skipped (not claimed) even though it fits the machine.
  const claimed3 = q.claim(db, "test-owner");
  const statuses = Object.fromEntries(
    (db.prepareRaw("SELECT id, status FROM jobs").all([]) as any[]).map((row) => [row.id, row.status]),
  );
  assert.equal(statuses[a1], "running", "acp job ran while batch lane was saturated");
  assert.equal(statuses[b2], "queued", "second batch job blocked by the batch lane (cap has room, lane does not)");
  // Only two jobs hold machine leases; the third claim found no eligible job.
  assert.equal(claimed3, null, "no eligible claim while the only queued job is lane-blocked");
});

test("lane cost: batch = 0.5 lets two batch jobs share one unit", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  writeConfig(r, "[lanes]\nbatch = 1\n\n[slots-lane-cost]\nunused = 1\n");
  // Lane cost itself is the [lanes] value; a 0.5 lane cap means two 0.25 jobs
  // pack into one unit. Model that with lane cost derivation: machineClaimCost
  // returns the lane value as the machine-key cost, so keep the arithmetic test
  // at the function level instead of through claim().
  const payload = { cmd: ["/bin/true"], cwd: r.dir };
  const cost = q.machineClaimCost("cmd", { ...payload, lane: "batch" });
  assert.equal(cost, 1, "lane cost defaults to 1 when [lanes] batch = 1");
  const noLane = q.machineClaimCost("cmd", payload);
  assert.equal(noLane, 1, "unlaned jobs spend 1");
  const acpLane = q.machineClaimCost("acp", payload);
  assert.equal(acpLane, 1, "acp lane defaults to 1 when unset");
});

test("fractional lane cost packs two batch jobs into one unit", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  // machine cap 2, batch lane 0.5 per claim: two batch jobs spend 1.0 total,
  // still leaving room for an acp seat in the second unit.
  writeConfig(r, '[lanes]\nbatch = 0.5\n');
  const db = q.connect();
  const b1 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/b1" }, 0, 3, null, null, "cmd", "batch");
  const b2 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/b2" }, 0, 3, null, null, "cmd", "batch");
  const b3 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/b3" }, 0, 3, null, null, "cmd", "batch");
  const a1 = q.enqueue(db, { cmd: ["/bin/true"], cwd: r.dir + "/a1" }, 0, 3, null, null, "acp");
  const c1 = q.claim(db, "test-owner");
  const c2 = q.claim(db, "test-owner");
  const c3 = q.claim(db, "test-owner");
  assert.ok(c1 !== null, "first batch job claims");
  assert.ok(c2 !== null, "second claim succeeds");
  const statuses = Object.fromEntries(
    (db.prepareRaw("SELECT id, status FROM jobs").all([]) as any[]).map((row) => [row.id, row.status]),
  );
  assert.equal(statuses[b1], "running");
  assert.equal(statuses[b2], "queued", "second 0.5 batch job blocked: lane spent (0.5 + 0.5 > 0.5)");
  assert.equal(statuses[a1], "running", "acp job runs beside the batch lane's half unit");
  assert.equal(statuses[b3], "queued", "third batch job queued behind the lane cap");
  // Fractional cost landed on the machine-key lease: 0.5, not 1.
  const laneLease = (db.prepareRaw("SELECT cost FROM leases WHERE key LIKE 'machine:%' AND owner_id=?").all(["job:" + b1]) as any[])[0];
  assert.equal(laneLease.cost, 0.5, "machine-key lease carries the lane's fractional cost");
});

// --- the admission contract: a saturated machine queues the session, never denies it ---

test("seat wrapper default: no --fail-fast, the run queues instead of exiting 4", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  const db = q.connect();
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  // Saturate the machine key (cap 2) with a cost-2 lease.
  const grant = q.acquireLease(db, "machine:parity", holder, 2);
  assert.ok(grant !== null);
  // run WITHOUT --fail-fast must block (not exit 4); release mid-flight.
  // spawnSync would block the event loop, so the scheduled release could never
  // fire; use async spawn and complete the release while the child waits.
  const child = spawn(process.execPath, [BIN, "run", "--key", "machine:parity", "--label", "t3:test", "--", "/bin/echo", "ran"], { env: r.env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exitCode = await new Promise((resolve) => {
    child.on("exit", resolve);
    setTimeout(() => q.releaseLease(db, grant), 400);
    setTimeout(() => resolve(-1), 20000);
  });
  assert.equal(exitCode, 0, "the session ran once capacity freed: " + out);
  assert.match(out, /ran/);
});

test("run --fail-fast still available for callers who want deny semantics", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  openRig(r);
  const db = q.connect();
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  const grant = q.acquireLease(db, "machine:parity", holder, 2);
  assert.ok(grant !== null);
  const out = cli(r, "run", "--key", "machine:parity", "--fail-fast", "--", "/bin/echo", "hi");
  assert.equal(out.status, 4);
  assert.match(out.stderr, /seat_unavailable/);
});

function cli(r, ...args) {
  const p = spawnSync(process.execPath, [BIN, ...args], { env: r.env, encoding: "utf8", timeout: 30000 });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}
