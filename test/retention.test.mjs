// Bounded storage: finished jobs and what hangs off them age out; live work, the
// newest ids and anything inside the retention period stay.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "@cutils/sqlite";
import { rig, cli, one, rows, startDaemon, waitFor, cleanup } from "./parity/helpers.mjs";

function exec(r, sql) {
  const db = Database.open(r.db);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.exec(sql);
  } finally {
    db.close();
  }
}

function count(r, table, where = "1") {
  return Number(one(r, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).n);
}

// Make a job, its events and its log files look `days` old.
function backdate(r, jid, days) {
  const s = days * 86400;
  exec(r, `UPDATE jobs SET created_at=created_at-${s} WHERE id=${jid}`);
  exec(r, `UPDATE events SET ts=ts-${s} WHERE job_id=${jid}`);
}

async function runJobs(r, n) {
  startDaemon(r);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const out = cli(r, "enqueue", "--cwd", r.dir, "--follow", "--", "echo", "job" + i);
    assert.equal(out.status, 0, out.stderr);
    ids.push(i + 1);
  }
  return ids;
}

const log = (r, name) => path.join(r.dir, "logs", name);

test("prune removes expired jobs with their events, logs and rows, and previews it first", { timeout: 60000 }, async () => {
  const r = rig();
  try {
    await runJobs(r, 3);
    const queued = Number(cli(r, "enqueue", "--cwd", r.dir, "--run-at", "+10000", "--", "true").stdout.trim());
    assert.ok(queued > 0);
    cli(r, "send", "job:1", "--payload", "{}");
    backdate(r, 1, 40);
    backdate(r, 2, 5);
    backdate(r, queued, 40);
    // an orphan log from a job that no longer exists, and an unrelated file
    fs.writeFileSync(log(r, "77-1.stdout.log"), "old");
    fs.writeFileSync(log(r, "keep.txt"), "mine");
    const past = new Date(Date.now() - 40 * 86400 * 1000);
    fs.utimesSync(log(r, "77-1.stdout.log"), past, past);
    fs.utimesSync(log(r, "keep.txt"), past, past);

    const preview = cli(r, "prune", "--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    const would = JSON.parse(preview.stdout);
    assert.equal(would.dry_run, true);
    assert.equal(would.older_than_s, 30 * 86400);
    assert.equal(would.jobs, 1);
    assert.equal(would.log_files, 3);
    assert.ok(would.events > 0);
    assert.equal(count(r, "jobs"), 4, "a dry run deletes nothing");
    assert.ok(fs.existsSync(log(r, "1-1.stdout.log")));

    const done = JSON.parse(cli(r, "prune").stdout);
    assert.deepEqual({ ...done, dry_run: true }, would);
    assert.deepEqual(rows(r, "SELECT id FROM jobs ORDER BY id").map((x) => Number(x.id)), [2, 3, queued]);
    assert.equal(count(r, "events", "job_id=1"), 0);
    assert.equal(count(r, "job_logs", "job_id=1"), 0);
    assert.equal(count(r, "mailbox", "owner_id='job:1'"), 0);
    assert.ok(!fs.existsSync(log(r, "1-1.stdout.log")));
    assert.ok(!fs.existsSync(log(r, "77-1.stdout.log")));
    assert.ok(fs.existsSync(log(r, "2-1.stdout.log")));
    assert.ok(fs.existsSync(log(r, "keep.txt")));
  } finally {
    await cleanup(r);
  }
});

test("prune keeps the newest job and event so ids are never reused", { timeout: 60000 }, async () => {
  const r = rig();
  try {
    await runJobs(r, 2);
    for (const d of r.daemons) d.child.kill("SIGTERM");
    await waitFor(() => r.daemons.every((d) => d.exited), 5000);
    exec(r, "UPDATE jobs SET created_at=created_at-9999999");
    exec(r, "UPDATE events SET ts=ts-9999999");
    const lastEvent = Number(one(r, "SELECT MAX(id) AS n FROM events").n);

    assert.equal(cli(r, "prune", "--older-than", "1h").status, 0);
    assert.deepEqual(rows(r, "SELECT id FROM jobs").map((x) => Number(x.id)), [2]);
    assert.equal(Number(one(r, "SELECT MAX(id) AS n FROM events").n), lastEvent);
    const next = Number(cli(r, "enqueue", "--cwd", r.dir, "--", "true").stdout.trim());
    assert.equal(next, 3);
    assert.ok(Number(one(r, "SELECT MAX(id) AS n FROM events").n) > lastEvent);
  } finally {
    await cleanup(r);
  }
});

test("the daemon prunes on its interval unless retention is off", { timeout: 60000 }, async () => {
  const r = rig();
  const config = path.join(r.dir, "config.toml");
  try {
    fs.writeFileSync(config, '[retention]\nttl = "off"\n');
    await runJobs(r, 2);
    for (const d of r.daemons) d.child.kill("SIGTERM");
    await waitFor(() => r.daemons.every((d) => d.exited), 5000);
    backdate(r, 1, 400);
    const refused = cli(r, "prune");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /retention is off/);

    const off = startDaemon(r, { COORDINATE_PRUNE_INTERVAL_S: "1" });
    await new Promise((res) => setTimeout(res, 2500));
    assert.equal(count(r, "jobs"), 2);
    off.child.kill("SIGTERM");
    await waitFor(() => off.exited, 5000);

    fs.writeFileSync(config, '[retention]\nttl = "7d"\n');
    startDaemon(r, { COORDINATE_PRUNE_INTERVAL_S: "1" });
    assert.ok(await waitFor(() => count(r, "jobs") === 1, 10000));
    assert.ok(await waitFor(() => count(r, "events", "kind='pruned'") === 1, 5000));
  } finally {
    await cleanup(r);
  }
});

test("prune rejects a bad config value and bad arguments", () => {
  const r = rig();
  try {
    assert.equal(cli(r, "prune", "--older-than", "0").status, 1);
    assert.equal(cli(r, "prune", "--everything").status, 1);
    fs.writeFileSync(path.join(r.dir, "config.toml"), '[retention]\nttl = "soon"\n');
    const bad = cli(r, "enqueue", "--cwd", r.dir, "--", "true");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /config\.toml:2: retention\.ttl/);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("prune keeps events the forwarder cursor has not passed", { timeout: 60000 }, async () => {
  const r = rig();
  try {
    await runJobs(r, 3);
    backdate(r, 1, 40);
    backdate(r, 2, 40);
    const last1 = Number(one(r, "SELECT MAX(id) AS n FROM events WHERE job_id=1").n);
    const cursor = path.join(r.dir, "state", "coordinate", "forward-cursor");
    fs.mkdirSync(path.dirname(cursor), { recursive: true });
    // the forwarder has delivered job 1's events but not job 2's
    fs.writeFileSync(cursor, String(last1) + "\n");
    const done = JSON.parse(cli(r, "prune").stdout);
    assert.ok(done.jobs >= 2);
    assert.equal(count(r, "events", "job_id=1"), 0);
    assert.ok(count(r, "events", "job_id=2") > 0, "undelivered events survive");
    // once the forwarder catches up, they go
    fs.writeFileSync(cursor, "999999\n");
    cli(r, "prune");
    assert.equal(count(r, "events", "job_id=2"), 0);
  } finally {
    await cleanup(r);
  }
});
