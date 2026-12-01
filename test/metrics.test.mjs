// `coordinate metrics`: the workload report read from the queue's own records.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { BIN, rig, cli, one, startDaemon, waitFor, cleanup } from "./parity/helpers.mjs";

const STUB = path.resolve(import.meta.dirname, "..", "fixtures", "stub_acp_agent.mjs");

function report(r, ...args) {
  const p = cli(r, "metrics", "--json", ...args);
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}

test("an empty queue reports zeros and says there is no history", () => {
  const r = rig();
  const m = report(r);
  assert.equal(m.v, 1);
  assert.equal(m.window_s, 7 * 86400);
  assert.equal(m.history_from, null);
  assert.equal(m.jobs.enqueued, 0);
  assert.equal(m.jobs.success_rate, null);
  assert.deepEqual(m.queue_wait, { count: 0, total_s: 0, p50_s: null, p95_s: null });
  const human = cli(r, "metrics");
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /last 7d \(no history yet\)/);
  assert.match(human.stdout, /NO DAEMON/);
});

test("jobs, agent sessions, seats and messages are counted", { timeout: 60000 }, async () => {
  const r = rig({ STUB_TURN_MS: "100", STUB_CHUNKS: "1", STUB_PERMISSION: "1" });
  fs.writeFileSync(path.join(r.dir, "agents.json"), JSON.stringify({ stub: { command: process.execPath, args: [STUB] } }));
  startDaemon(r);
  try {
    assert.equal(cli(r, "enqueue", "--cwd", r.dir, "--follow", "--", "true").status, 0);
    assert.equal(cli(r, "enqueue", "--cwd", r.dir, "--follow", "--", "false").status, 1);
    assert.equal(cli(r, "enqueue", "--acp", "stub", "--cwd", r.dir, "--prompt", "hi", "--follow").status, 0);
    assert.equal(cli(r, "run", "--key", "machine:parity", "--", "true").status, 0);
    assert.equal(cli(r, "run", "--key", "machine:parity", "--cost", "999", "--", "true").status, 4);
    cli(r, "send", "job:1", "note");

    const m = report(r, "--since", "1h");
    assert.equal(m.jobs.enqueued, 3);
    assert.equal(m.jobs.done, 2);
    assert.equal(m.jobs.failed, 1);
    assert.equal(m.jobs.success_rate, 2 / 3);
    assert.deepEqual(m.jobs.by_kind, [{ name: "cmd", count: 2 }, { name: "acp", count: 1 }]);
    assert.equal(m.run_time.count, 3);
    assert.equal(m.queue_wait.count, 3);
    assert.ok(m.queue_wait.p95_s >= 0 && m.queue_wait.p95_s < 60);
    assert.equal(m.seats.started, 1);
    assert.equal(m.seats.refused, 1);
    assert.equal(m.tool_runs.started, 0);
    assert.equal(m.acp.sessions, 1);
    assert.equal(m.acp.permissions_rejected, 1);
    assert.deepEqual(m.acp.agents, [{ name: "stub", count: 1 }]);
    assert.equal(m.messages.sent, 1);
    assert.deepEqual(m.repos, [{ name: r.dir, count: 3 }]);
    assert.ok(m.now.daemon_pid > 0);

    const human = cli(r, "metrics", "--since", "all").stdout;
    assert.match(human, /all history \(history since /);
    assert.match(human, /3 enqueued, 2 done, 1 failed/);
    assert.match(human, /seats +1 granted, 1 refused/);
    assert.match(human, /1 ACP sessions \(stub 1\)/);
  } finally {
    await cleanup(r);
  }
});

test("metrics rejects a bad window", () => {
  const r = rig();
  const p = cli(r, "metrics", "--since", "yesterday");
  assert.equal(p.status, 1);
  assert.match(p.stderr, /--since/);
});

test("a stopped run releases its seat and is recorded", { timeout: 30000 }, async () => {
  const r = rig();
  const child = spawn(process.execPath, [BIN, "run", "--key", "machine:parity", "--", "sleep", "20"], { env: r.env, stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  try {
    await waitFor(() => report(r).seats.started === 1, 10000);
    assert.equal(report(r).now.seats_active, 1);
    child.kill("SIGTERM");
    await exited;
    const m = report(r);
    assert.equal(m.now.seats_active, 0);
    assert.equal(m.now.machine_used, 0);
    assert.equal(one(r, "SELECT COUNT(*) AS n FROM events WHERE kind='run_ended'").n, 1);
    assert.ok(m.seats.held_s > 0 && m.seats.held_s < 20);
  } finally {
    child.kill("SIGKILL");
    await cleanup(r);
  }
});
