// The ACP lane seen from the CLI and the daemon: choosing an agent, answering its
// permission requests, reading its output, and failures that must land on the
// job, never on the dispatcher.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { rig, cli, one, rows, startDaemon, waitFor, cleanup } from "./parity/helpers.mjs";

const STUB = path.resolve(import.meta.dirname, "..", "fixtures", "stub_acp_agent.mjs");

// A rig whose user agents.json (beside config.toml) names the stub agent.
function stubRig(env = {}) {
  const r = rig({ STUB_TURN_MS: "100", STUB_CHUNKS: "2", ...env });
  fs.writeFileSync(path.join(r.dir, "agents.json"), JSON.stringify({ stub: { command: process.execPath, args: [STUB] } }));
  return r;
}

function follow(r, ...extra) {
  return cli(r, "enqueue", "--acp", "stub", "--cwd", r.dir, "--prompt", "hi", "--follow", ...extra);
}

function events(r, jid, kind) {
  return rows(r, `SELECT data FROM events WHERE job_id=${jid} AND kind='${kind}'`).map((e) => JSON.parse(e.data || "{}"));
}

test("--follow prints the agent's reply and exits 0", { timeout: 30000 }, async () => {
  const r = stubRig();
  startDaemon(r);
  try {
    const out = follow(r);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /stub chunk 0stub chunk 1/);
    assert.match(out.stderr, /job 1 done/);
    assert.equal(events(r, 1, "acp_session").length, 1);
    assert.match(cli(r, "jobs").stdout, /acp:stub hi/);
  } finally {
    await cleanup(r);
  }
});

test("permission requests are rejected unless the job or config allows them", { timeout: 60000 }, async () => {
  const r = stubRig({ STUB_PERMISSION: "1" });
  startDaemon(r);
  try {
    const rejected = follow(r);
    assert.equal(rejected.status, 0, rejected.stderr);
    assert.match(rejected.stdout, /permission no/);
    assert.match(one(r, "SELECT outcome FROM jobs WHERE id=1").outcome, /1 permission request\(s\) rejected.*--permission allow/);
    assert.deepEqual(events(r, 1, "permission"), [{ decision: "rejected", title: "delete build output" }]);

    const flagged = follow(r, "--permission", "allow");
    assert.match(flagged.stdout, /permission yes/);
    assert.deepEqual(events(r, 2, "permission").map((e) => e.decision), ["allowed"]);

    fs.writeFileSync(path.join(r.dir, "config.toml"), '[acp]\npermission = "allow"\n');
    assert.match(follow(r).stdout, /permission yes/);
    assert.match(follow(r, "--permission", "reject").stdout, /permission no/);
  } finally {
    await cleanup(r);
  }
});

test("a missing agent binary fails the job and leaves the daemon running", { timeout: 30000 }, async () => {
  const r = rig();
  const registry = path.join(r.dir, "ghosts.json");
  fs.writeFileSync(registry, JSON.stringify({ ghost: { command: path.join(r.dir, "no-such-agent") } }));
  const out = cli(r, "enqueue", "--acp", "ghost", "--cwd", r.dir, "--prompt", "hi", "--registry", registry);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /warning: .*no-such-agent not found/);
  const jid = Number(out.stdout.trim());
  const daemon = startDaemon(r);
  try {
    assert.ok(await waitFor(() => one(r, "SELECT status FROM jobs WHERE id=" + jid).status === "failed", 10000), fs.readFileSync(daemon.logPath, "utf8"));
    assert.match(one(r, "SELECT outcome FROM jobs WHERE id=" + jid).outcome, /no-such-agent/);
    assert.equal(events(r, jid, "failed").length, 1);
    const next = cli(r, "enqueue", "--cwd", r.dir, "--follow", "--", "echo", "still-alive");
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /still-alive/);
  } finally {
    await cleanup(r);
  }
});

test("a missing working directory fails the job with the reason", { timeout: 30000 }, async () => {
  const r = stubRig();
  startDaemon(r);
  try {
    const out = cli(r, "enqueue", "--acp", "stub", "--cwd", path.join(r.dir, "gone"), "--prompt", "hi", "--follow");
    assert.equal(out.status, 1);
    assert.match(out.stderr, /job 1 failed .*gone/);
  } finally {
    await cleanup(r);
  }
});

test("cancelling a running agent session records one terminal event", { timeout: 30000 }, async () => {
  const r = stubRig({ STUB_FOREVER: "1", COORDINATE_LEASE_S: "3" });
  startDaemon(r);
  try {
    const jid = Number(cli(r, "enqueue", "--acp", "stub", "--cwd", r.dir, "--prompt", "hi").stdout.trim());
    assert.ok(await waitFor(() => events(r, jid, "acp_session").length === 1, 10000));
    assert.equal(cli(r, "cancel", String(jid)).status, 0);
    // give the daemon several ticks to observe the cancel and finish the handle
    await new Promise((res) => setTimeout(res, 2500));
    assert.equal(events(r, jid, "cancelled").length, 1);
  } finally {
    await cleanup(r);
  }
});

test("wait reports failure and timeout through its exit code", { timeout: 30000 }, async () => {
  const r = rig();
  try {
    const jid = cli(r, "enqueue", "--cwd", r.dir, "--shell", "--", "echo oops >&2; exit 3").stdout.trim();
    const pending = cli(r, "wait", jid, "--timeout", "1s");
    assert.equal(pending.status, 124, pending.stderr);
    assert.match(pending.stderr, /no daemon/);
    startDaemon(r);
    const failed = cli(r, "wait", jid, "--timeout", "20s");
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /oops/);
    assert.equal(cli(r, "wait", "999").status, 1);
  } finally {
    await cleanup(r);
  }
});

test("enqueue rejects unknown agents and bad permission values before queueing", () => {
  const r = stubRig();
  try {
    const unknown = cli(r, "enqueue", "--acp", "nobody", "--cwd", r.dir, "--prompt", "hi");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown acp agent: nobody \(known: claude, .*stub/);
    assert.equal(cli(r, "enqueue", "--acp", "stub", "--cwd", r.dir, "--prompt", "hi", "--permission", "maybe").status, 1);
    assert.equal(cli(r, "enqueue", "--permission", "allow", "--cwd", r.dir, "--", "true").status, 1);
    assert.equal(one(r, "SELECT COUNT(*) AS n FROM jobs").n, 0);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("acp list shows built-in and user agents, acp check runs the handshake", () => {
  const r = stubRig();
  try {
    const list = cli(r, "acp", "list", "--json");
    assert.equal(list.status, 0, list.stderr);
    const agents = list.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const byName = Object.fromEntries(agents.map((a) => [a.name, a]));
    assert.equal(byName.claude.source, "builtin");
    assert.equal(byName.claude.command, "claude-agent-acp");
    assert.equal(byName.stub.source, "file");
    assert.equal(byName.stub.installed, true);

    const ok = cli(r, "acp", "check", "stub");
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.protocolVersion, 1);
    assert.equal(report.loadSession, true);
    assert.equal(cli(r, "acp", "check", "nobody").status, 1);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
