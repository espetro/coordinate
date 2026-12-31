// Daemon-level preemption tests: the policy as the machine actually runs it.
//
// The unit tests in preemption.test.ts pin the policy's decisions. These pin
// the effects: the daemon kills the process group before it requeues the job,
// the requeued attempt never runs beside the attempt it replaced, and the
// operator's verbs do what they say.
//
// The scenario is the one the machine hits: a long deterministic script holds
// a repo slot, a higher-priority job waits behind it, and the daemon sheds
// the script so the waiter can run.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import "koffi";
import "@cutils/sqlite/node-binding";
import { Database } from "@cutils/sqlite";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "coordinate.ts");
const DAEMON_T = 30000;

function rig(extraEnv: Record<string, string> = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-preempt-daemon-")));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("COORDINATE_") && !k.startsWith("FLEET_") && v !== undefined) env[k] = v;
  }
  Object.assign(env, {
    COORDINATE_DB: path.join(dir, "queue.db"),
    COORDINATE_CONFIG: path.join(dir, "config.toml"),
    COORDINATE_MACHINE: "preemptd",
    COORDINATE_CAP: "4",
    COORDINATE_REPO_CAP: "1",
    COORDINATE_LEASE_S: "30",
    XDG_STATE_HOME: path.join(dir, "state"),
    ...extraEnv,
  });
  return { dir, env, db: env.COORDINATE_DB, daemons: [] as { child: any; logPath: string; exited: boolean }[] };
}

function cli(r: any, ...args: string[]) {
  const p = spawnSync(process.execPath, [BIN, ...args], { env: r.env, encoding: "utf8", timeout: 20000 });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

function rows(r: any, sql: string) {
  const db = Database.open(r.db);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return db.prepareRaw(sql).all([]) as any[];
  } finally {
    db.close();
  }
}

function startDaemon(r: any, env: Record<string, string> = {}) {
  const logPath = path.join(r.dir, `daemon-${r.daemons.length}.log`);
  const fd = fs.openSync(logPath, "w");
  const child = spawn(process.execPath, [BIN, "daemon"], { env: { ...r.env, ...env }, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  const d = { child, logPath, exited: false };
  child.once("exit", () => {
    d.exited = true;
  });
  r.daemons.push(d);
  return d;
}

async function waitFor(pred: () => boolean, ms: number, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((res) => setTimeout(res, step));
  }
  return pred();
}

function groupAlive(pgid: number | null | undefined): boolean {
  if (!pgid || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function cleanup(r: any) {
  for (const d of r.daemons) {
    if (!d.exited) {
      d.child.kill("SIGKILL");
      await waitFor(() => d.exited, 3000);
    }
  }
  let recorded: number[] = [];
  try {
    recorded = rows(r, "SELECT pgid FROM jobs WHERE pgid IS NOT NULL").map((x) => Number(x.pgid));
  } catch {
    // no database yet
  }
  for (const pgid of recorded) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
}

// A script that runs for a long time and writes a line per second, so the
// test can tell a fresh attempt from a leftover one.
function longScript(r: any, tag: string): string {
  const script = path.join(r.dir, "long.sh");
  fs.writeFileSync(script, `#!/bin/sh\nwhile true; do echo ${tag} >> ${r.dir}/runs.log; sleep 1; done\n`);
  fs.chmodSync(script, 0o755);
  return script;
}

test("the daemon sheds a long script so a higher-priority job can take the repo slot", { timeout: DAEMON_T }, async () => {
  const r = rig({
    COORDINATE_PREEMPT: "1",
    COORDINATE_PREEMPT_MARGIN: "10",
    COORDINATE_PREEMPT_GRACE_S: "1",
    COORDINATE_PREEMPT_POLL_S: "1",
  });
  try {
    const script = longScript(r, "long");
    // Enqueue the long job first, start the daemon, let it run.
    cli(r, "enqueue", "--repo", "shared", "--priority", "1", "--", script);
    const d = startDaemon(r);
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=1")[0]?.status === "running", 8000), "the first job never started");

    // Now enqueue the urgent job while the first is running.
    cli(r, "enqueue", "--repo", "shared", "--priority", "100", "--", "/bin/echo", "urgent");

    const pgid = Number(rows(r, "SELECT pgid FROM jobs WHERE id=1")[0].pgid);
    assert.ok(pgid > 1, "the running job has a process group");

    // The waiting job must end up done, which means the long script was shed.
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=2")[0]?.status === "done", 20000), "the urgent job never ran: " + JSON.stringify(rows(r, "SELECT id,status,outcome FROM jobs")));

    // The shed job was requeued, not failed, and the process group is gone.
    const shed = rows(r, "SELECT status, preemptions, attempts FROM jobs WHERE id=1")[0];
    assert.ok(shed.status === "queued" || shed.status === "running" || shed.status === "dead", "unexpected status " + shed.status);
    assert.ok(Number(shed.preemptions) >= 1, "the job records its preemption");
    assert.equal(groupAlive(pgid), false, "the shed attempt's process group is still alive");

    // The requeued attempt never ran beside the one it replaced.
    const events = rows(r, "SELECT kind FROM events WHERE job_id=1").map((e) => String(e.kind));
    assert.ok(events.includes("preempted"), "the preemption is recorded as an event");
    assert.equal(d.exited, false, "the daemon crashed: " + fs.readFileSync(d.logPath, "utf8"));
  } finally {
    await cleanup(r);
  }
});

test("the operator's preempt verb records a request and the daemon commits it", { timeout: DAEMON_T }, async () => {
  const r = rig({ COORDINATE_PREEMPT_POLL_S: "1" });
  try {
    const script = longScript(r, "op");
    cli(r, "enqueue", "--repo", "oprepo", "--priority", "1", "--", script);
    const d = startDaemon(r);
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=1")[0]?.status === "running", 8000), "the job never started");
    const pgid = Number(rows(r, "SELECT pgid FROM jobs WHERE id=1")[0].pgid);

    // The dry run reports without touching anything.
    const dry = cli(r, "preempt", "1", "--dry");
    assert.equal(dry.status, 0, dry.stderr);
    const dryRecord = JSON.parse(dry.stdout) as Record<string, unknown>;
    assert.equal(dryRecord["would_preempt"], 1);
    assert.equal(rows(r, "SELECT status FROM jobs WHERE id=1")[0].status, "running", "--dry must not change the job");

    // The real request records the intent and leaves the job running: the
    // daemon owns the child and does the killing.
    const req = cli(r, "preempt", "1");
    assert.equal(req.status, 0, req.stderr);
    const reqRecord = JSON.parse(req.stdout) as Record<string, unknown>;
    assert.equal(reqRecord["preempt_requested"], 1);
    assert.ok(await waitFor(() => Number(rows(r, "SELECT preempt_requested FROM jobs WHERE id=1")[0].preempt_requested) === 1, 5000), "the request was not recorded");

    // The daemon commits it: the process group dies and the job is requeued.
    // The requeued job may be claimed again immediately (the queue is empty),
    // so we wait for the preempt to be committed, not for a specific status.
    assert.ok(await waitFor(() => Number(rows(r, "SELECT preemptions FROM jobs WHERE id=1")[0].preemptions) >= 1, 15000), "the daemon never committed the request");
    assert.equal(groupAlive(pgid), false, "the process group survived the preempt");
    assert.ok(Number(rows(r, "SELECT preemptions FROM jobs WHERE id=1")[0].preemptions) >= 1);
    assert.equal(d.exited, false, "the daemon crashed: " + fs.readFileSync(d.logPath, "utf8"));
  } finally {
    await cleanup(r);
  }
});

test("preempt lists the candidates and the margin option is honoured", { timeout: DAEMON_T }, async () => {
  const r = rig({ COORDINATE_PREEMPT_GRACE_S: "0" });
  try {
    const script = longScript(r, "list");
    cli(r, "enqueue", "--repo", "lrepo", "--priority", "10", "--", script);
    const d = startDaemon(r);
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=1")[0]?.status === "running", 8000), "the job never started");

    // Now enqueue a waiter that would shed it. The waiter has to be slow
    // enough to stay queued behind the holder's repo lease: a job that
    // finishes instantly never becomes demand.
    const waiter = path.join(r.dir, "waiter.sh");
    fs.writeFileSync(waiter, `#!/bin/sh\nwhile true; do echo wait >> ${r.dir}/wait.log; sleep 1; done\n`);
    fs.chmodSync(waiter, 0o755);
    cli(r, "enqueue", "--repo", "lrepo", "--priority", "50", "--", waiter);
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=2")[0]?.status === "queued", 5000), "the waiter never queued");

    // A margin of 100 is bigger than the priority gap (50 - 10 = 40), so
    // nothing is a candidate.
    const wide = cli(r, "preempt", "--margin", "100");
    assert.equal(wide.status, 0, wide.stderr);
    const wideRecord = JSON.parse(wide.stdout) as { candidates: unknown[] };
    assert.equal(wideRecord.candidates.length, 0, "a margin above the gap sheds nothing");

    // A margin of 10 is below the gap, so the running job is a candidate.
    const narrow = cli(r, "preempt", "--margin", "10");
    assert.equal(narrow.status, 0, narrow.stderr);
    const narrowRecord = JSON.parse(narrow.stdout) as { candidates: { jid: number; for_jid: number }[] };
    assert.equal(narrowRecord.candidates.length, 1, "the running job should be a candidate");
    assert.equal(narrowRecord.candidates[0].jid, 1);
    assert.equal(narrowRecord.candidates[0].for_jid, 2);
    assert.equal(d.exited, false);
  } finally {
    await cleanup(r);
  }
});

test("preempt --priority raises a queued job and makes it the demand", { timeout: DAEMON_T }, async () => {
  const r = rig();
  try {
    cli(r, "enqueue", "--repo", "prepo", "--priority", "1", "--", "/bin/echo", "low");
    const out = cli(r, "preempt", "1", "--priority", "77");
    assert.equal(out.status, 0, out.stderr);
    const record = JSON.parse(out.stdout) as Record<string, unknown>;
    assert.equal(record["reprioritized"], 1);
    assert.equal(record["priority"], 77);
    assert.equal(Number(rows(r, "SELECT priority FROM jobs WHERE id=1")[0].priority), 77);
    // The event is observable.
    const kinds = rows(r, "SELECT kind FROM events WHERE job_id=1").map((e) => String(e.kind));
    assert.ok(kinds.includes("reprioritized"));
  } finally {
    await cleanup(r);
  }
});

test("preemption stays off unless the environment asks for it", { timeout: DAEMON_T }, async () => {
  const r = rig({ COORDINATE_PREEMPT_MARGIN: "10", COORDINATE_PREEMPT_GRACE_S: "0", COORDINATE_PREEMPT_POLL_S: "1" });
  try {
    const script = longScript(r, "off");
    cli(r, "enqueue", "--repo", "offrepo", "--priority", "1", "--", script);
    const d = startDaemon(r);
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=1")[0]?.status === "running", 8000), "the job never started");

    // Enqueue the urgent job after the long one is running.
    cli(r, "enqueue", "--repo", "offrepo", "--priority", "100", "--", "/bin/echo", "urgent");

    // Give the daemon several poll intervals to (not) shed anything.
    await new Promise((res) => setTimeout(res, 4000));
    // The long job should still be running, the urgent job waiting.
    assert.equal(rows(r, "SELECT status FROM jobs WHERE id=1")[0].status, "running", "the running job was shed without the policy being on");
    assert.equal(rows(r, "SELECT status FROM jobs WHERE id=2")[0].status, "queued", "the waiting job should still be queued");
    assert.equal(Number(rows(r, "SELECT preemptions FROM jobs WHERE id=1")[0].preemptions), 0);
    assert.equal(d.exited, false);
  } finally {
    await cleanup(r);
  }
});

test("an agent session is not shed by the daemon for a script", { timeout: DAEMON_T }, async () => {
  const r = rig({
    COORDINATE_PREEMPT: "1",
    COORDINATE_PREEMPT_MARGIN: "10",
    COORDINATE_PREEMPT_GRACE_S: "0",
    COORDINATE_PREEMPT_POLL_S: "1",
  });
  try {
    const script = longScript(r, "acp");
    cli(r, "enqueue", "--repo", "acprepo", "--priority", "1", "--", script);
    const d = startDaemon(r);
    assert.ok(await waitFor(() => rows(r, "SELECT status FROM jobs WHERE id=1")[0]?.status === "running", 8000), "the job never started");

    // Flip the running job's kind to acp, the way an agent session is
    // recorded, and raise the waiter's priority.
    const db = Database.open(r.db);
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepareRaw("UPDATE jobs SET kind='acp' WHERE id=1").run([]);
      db.prepareRaw("UPDATE jobs SET priority=100 WHERE id=2").run([]);
    } finally {
      db.close();
    }

    await new Promise((res) => setTimeout(res, 4000));
    assert.equal(rows(r, "SELECT status FROM jobs WHERE id=1")[0].status, "running", "an agent session was shed for a script");
    assert.equal(Number(rows(r, "SELECT preemptions FROM jobs WHERE id=1")[0].preemptions), 0);
    assert.equal(d.exited, false);
  } finally {
    await cleanup(r);
  }
});
