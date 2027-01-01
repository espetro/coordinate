// Regression tests for two defects found during the coordinate 0.7.4 rollout.
//
// 1. `coordinate cap set --machine-cap N` wrote the cap into the machine-NAME
//    setting. The CLI passed the literal "machine" to setCap, while the cap
//    reader looks up the key "machine_cap". "machine" is also the key the
//    daemon records its own identity in (SETTING_MACHINE), so the command
//    overwrote the recorded machine name with the cap number and left the
//    actual cap unchanged. `cap show` then reported the cap it never set, and
//    the machine name came back as the number.
//
// 2. `coordinate daemon restart` killed the running job processes, one lease
//    TTL later. The handoff was correct in the first half (the old daemon
//    SIGTERMed, its detached children survived) and wrong in the second: the
//    old daemon left its leases to expire, so the new daemon's reaper found
//    them expired and SIGKILLed each job's process group before requeueing
//    it. The work was lost and the job started over.
//
//    The fix has two halves. The stopping daemon releases its leases, so the
//    next daemon never sees them as expired. And the next daemon adopts a
//    job whose process group is still alive instead of spawning a second
//    attempt beside the survivor.
//
// These are the shipped-binary behaviours, so the tests drive the compiled
// artifact where one is available and the source otherwise.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import "koffi";
import "@cutils/sqlite/node-binding";

// The compiled artifact when it exists, the source entry otherwise. The
// source path exercises the same code through node.
function cli(): { cmd: string; args: string[] } {
  const version = (JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8")) as { version: string }).version;
  const dist = path.join(process.cwd(), "dist", "coordinate-" + version + "-darwin-arm64");
  if (fs.existsSync(dist)) {
    return { cmd: dist, args: [] };
  }
  return { cmd: process.execPath, args: [path.join(process.cwd(), "bin", "coordinate.ts")] };
}

function runCli(args: string[], env: Record<string, string>): { code: number; stdout: string; stderr: string } {
  const { cmd, args: pre } = cli();
  const r = spawnSync(cmd, [...pre, ...args], { env: { ...process.env, ...env }, encoding: "utf-8" });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function freshEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    COORDINATE_DB: path.join(dir, "queue.db"),
    COORDINATE_MACHINE: "captest",
    COORDINATE_CONFIG: path.join(dir, "none.toml"),
    COORDINATE_LEASE_S: "30",
    COORDINATE_CAP: "3",
    ...extra,
  };
}

// --- defect 1: cap set wrote the machine name ---

test("cap set --machine-cap changes the cap and leaves the machine name alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-capset-"));
  const env = freshEnv(dir);
  const before = runCli(["cap", "show"], env);
  assert.equal(before.code, 0, before.stderr);
  const beforeJson = JSON.parse(before.stdout) as { machine_cap: number; machine: string };
  assert.equal(beforeJson.machine_cap, 3, "the default cap should be 3 before the command");
  assert.equal(beforeJson.machine, "captest", "the machine name should be the env value before the command");

  const set = runCli(["cap", "set", "--machine-cap", "25"], env);
  assert.equal(set.code, 0, set.stderr);
  const setJson = JSON.parse(set.stdout) as { machine_cap: number; machine: string };
  // The cap the command was given is the cap that is now in force.
  assert.equal(setJson.machine_cap, 25, "cap set --machine-cap 25 must set the cap to 25");
  // The machine name is not the cap. This is the exact corruption the
  // rollout found: the cap landed in the machine-name setting.
  assert.equal(setJson.machine, "captest", "cap set must not overwrite the recorded machine name");

  // And it survives a separate process reading the same database.
  const after = runCli(["cap", "show"], env);
  assert.equal(after.code, 0, after.stderr);
  const afterJson = JSON.parse(after.stdout) as { machine_cap: number; machine: string };
  assert.equal(afterJson.machine_cap, 25, "the cap must persist across processes");
  assert.equal(afterJson.machine, "captest", "the machine name must persist across processes");
});

test("cap set --repo-cap changes the repo cap", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-repocap-"));
  const env = freshEnv(dir);
  const set = runCli(["cap", "set", "--repo-cap", "4"], env);
  assert.equal(set.code, 0, set.stderr);
  const json = JSON.parse(set.stdout) as { repo_cap: number; machine: string };
  assert.equal(json.repo_cap, 4, "cap set --repo-cap 4 must set the repo cap to 4");
  assert.equal(json.machine, "captest", "cap set must not overwrite the recorded machine name");
});

// --- defect 2: daemon restart killed the running jobs ---

test("a daemon restart hands the running job over instead of killing it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-handoff-"));
  const env = freshEnv(dir, { XDG_STATE_HOME: path.join(dir, "state") });
  const tickFile = path.join(dir, "ticks.log");
  const script = path.join(dir, "long.sh");
  fs.writeFileSync(script, "#!/bin/sh\nwhile true; do echo tick >> " + tickFile + "; sleep 1; done\n");
  fs.chmodSync(script, 0o755);

  const { cmd, args: pre } = cli();
  const envFull = { ...process.env, ...env };

  const enq = spawnSync(cmd, [...pre, "enqueue", "--repo", "captest", "--", script], { env: envFull, encoding: "utf-8" });
  assert.equal(enq.status, 0, enq.stderr);

  const daemon = spawn(cmd, [...pre, "daemon"], { env: envFull, stdio: "ignore", detached: false });
  try {
    // Wait for the job to be claimed and running.
    let pgid = 0;
    for (let i = 0; i < 60 && pgid === 0; i++) {
      await new Promise((res) => setTimeout(res, 250));
      const st = runCli(["jobs", "--json"], env);
      for (const line of st.stdout.split("\n")) {
        if (!line.trim()) continue;
        const job = JSON.parse(line) as { status: string; pgid: number | null };
        if (job.status === "running" && job.pgid !== null) {
          pgid = job.pgid;
        }
      }
    }
    assert.ok(pgid > 1, "the job never started");

    // Restart the daemon. The old one is SIGTERMed; its detached child
    // survives, and the new one must adopt it.
    const restart = runCli(["daemon", "restart"], env);
    assert.equal(restart.code, 0, restart.stderr);
    const restartJson = JSON.parse(restart.stdout) as { action: string };
    assert.equal(restartJson.action, "restarted", "the daemon should have restarted: " + restart.stdout);

    // The immediate check: the process group is still alive right after the
    // handoff. The pre-fix build passed this too; the kill came later.
    assert.ok(processAlive(pgid), "the job's process group died during the handoff");

    // The real check: the lease TTL. Before the fix, the new daemon's reaper
    // found the old lease expired and SIGKILLed the group one TTL later.
    // LEASE_S is 30 in this test's env, so wait well past it.
    await new Promise((res) => setTimeout(res, 45000));

    assert.ok(processAlive(pgid), "the job's process group was killed after the lease TTL: the reaper reaped the handoff survivor");

    // And the work kept making progress the whole time.
    const ticks = fs.existsSync(tickFile) ? fs.readFileSync(tickFile, "utf-8").trim().split("\n").length : 0;
    assert.ok(ticks > 10, "the job stopped making progress across the handoff (ticks: " + ticks + ")");

    // The job was handed over, not restarted: the attempt counter did not
    // move, so the work was never run twice.
    const st = runCli(["jobs", "--json"], env);
    const job = JSON.parse(st.stdout.split("\n").filter(Boolean)[0]) as { attempts: number; status: string };
    assert.equal(job.attempts, 1, "the handoff must not count as a new attempt");
  } finally {
    try {
      process.kill(daemon.pid as number, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
