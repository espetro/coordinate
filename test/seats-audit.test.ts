// Seats and audit tests: the observability mode knob, the `coordinate audit`
// classifier, the fail-fast run option, and the machine-key lease limit.
// Classifier cases are pure: they inject a fake process table, so the suite
// never depends on what happens to be running on the test host.
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import "koffi";
import "@cutils/sqlite/node-binding";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "coordinate.ts");

function rig() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-audit-")));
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

function cli(r, ...args) {
  const p = spawnSync(process.execPath, [BIN, ...args], { env: r.env, encoding: "utf8", timeout: 30000 });
  return { status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

// --- observability mode knob ---

test("observability defaults to queue-only", async () => {
  const r = rig();
  const cfg = await import("../src/config.ts");
  delete process.env["COORDINATE_OBSERVABILITY"];
  process.env["COORDINATE_CONFIG"] = r.env.COORDINATE_CONFIG;
  fs.writeFileSync(r.env.COORDINATE_CONFIG, "");
  assert.equal(cfg.observabilityMode(), "queue-only");
  assert.equal(cfg.observabilityFull(), false);
});

test("observability mode=full and the env override", async () => {
  const r = rig();
  const cfg = await import("../src/config.ts");
  process.env["COORDINATE_CONFIG"] = r.env.COORDINATE_CONFIG;
  delete process.env["COORDINATE_OBSERVABILITY"];
  fs.writeFileSync(r.env.COORDINATE_CONFIG, '[observability]\nmode = "full"\n');
  assert.equal(cfg.observabilityMode(), "full");
  assert.equal(cfg.observabilityFull(), true);
  // Env override wins in both directions.
  process.env["COORDINATE_OBSERVABILITY"] = "queue-only";
  assert.equal(cfg.observabilityFull(), false);
  process.env["COORDINATE_OBSERVABILITY"] = "full";
  fs.writeFileSync(r.env.COORDINATE_CONFIG, "");
  assert.equal(cfg.observabilityFull(), true);
  process.env["COORDINATE_OBSERVABILITY"] = "bogus";
  assert.throws(() => cfg.observabilityFull(), /queue-only/);
  delete process.env["COORDINATE_OBSERVABILITY"];
  fs.writeFileSync(r.env.COORDINATE_CONFIG, '[observability]\nmode = "bogus"\n');
  assert.throws(() => cfg.observabilityMode(), /queue-only/);
});

// --- audit classifier (pure, injected table) ---

test("classifier: queued, seated, unseated-t3, ad-hoc", async () => {
  const { classify } = await import("../src/audit.ts");
  // Process tree:
  //   100 t3 serve (runtime)
  //    └ 200 bash -c claude (unseated-t3)
  //  300 coordinate run (lease owner pid:300, key machine:parity)
  //    └ 310 devin acp (seated)
  //  400 coordinator pid for a running job (pgid 400, jid 7)
  //    └ 410 claude (queued)
  //  500 lone claude (ad-hoc)
  const procs = [
    { pid: 100, ppid: 1, pgid: 100, argv0: "/Users/x/.t3/runtime/versions/0.1.10/t3" },
    { pid: 200, ppid: 100, pgid: 200, argv0: "/usr/bin/claude" },
    { pid: 300, ppid: 1, pgid: 300, argv0: "/usr/local/bin/coordinate" },
    { pid: 310, ppid: 300, pgid: 310, argv0: "/usr/local/bin/devin" },
    { pid: 400, ppid: 1, pgid: 400, argv0: "/usr/local/bin/coordinate" },
    { pid: 410, ppid: 400, pgid: 410, argv0: "/Users/x/.local/bin/claude" },
    { pid: 500, ppid: 1, pgid: 500, argv0: "/opt/homebrew/bin/claude" },
    { pid: 600, ppid: 1, pgid: 600, argv0: "/usr/sbin/syslogd" },
  ];
  const rows = classify({
    procs,
    leaseOwners: [{ owner: "pid:300", key: "machine:parity" }],
    runningJobs: [{ jid: 7, pgid: 410 }],
    parkedJobs: [],
    nowPid: 99999,
  });
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  // Only agent-named binaries are classified; t3, coordinate, syslogd are not.
  assert.deepEqual([...byPid.keys()].sort(), [200, 310, 410, 500]);
  assert.equal(byPid.get(200).cls, "unseated-t3");
  assert.match(byPid.get(200).detail, /no lease/);
  assert.equal(byPid.get(310).cls, "seated");
  assert.equal(byPid.get(310).leaseKey, "machine:parity");
  assert.equal(byPid.get(410).cls, "queued");
  assert.equal(byPid.get(410).jobId, 7);
  assert.equal(byPid.get(500).cls, "ad-hoc");
});

test("classifier: a forged job pid without a running row is not queued", async () => {
  const { classify } = await import("../src/audit.ts");
  const procs = [
    { pid: 10, ppid: 1, pgid: 10, argv0: "/bin/zsh" },
    { pid: 11, ppid: 10, pgid: 11, argv0: "/usr/bin/claude" },
  ];
  const rows = classify({
    procs,
    leaseOwners: [],
    runningJobs: [],
    parkedJobs: [],
    nowPid: 99999,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cls, "ad-hoc");
});

test("classifier: a parked job shows as parked", async () => {
  const { classify } = await import("../src/audit.ts");
  const procs = [
    { pid: 20, ppid: 1, pgid: 20, argv0: "/usr/bin/claude" },
  ];
  const rows = classify({
    procs,
    leaseOwners: [],
    runningJobs: [],
    parkedJobs: [{ jid: 3, pgid: 20 }],
    nowPid: 99999,
  });
  assert.equal(rows[0].cls, "parked");
  assert.equal(rows[0].jobId, 3);
});

test("classifier: seat outranks a same-group job row", async () => {
  const { classify } = await import("../src/audit.ts");
  const procs = [{ pid: 30, ppid: 1, pgid: 30, argv0: "/usr/bin/codex" }];
  const rows = classify({
    procs,
    leaseOwners: [{ owner: "pid:30", key: "machine:parity" }],
    runningJobs: [{ jid: 9, pgid: 30 }],
    parkedJobs: [],
    nowPid: 99999,
  });
  assert.equal(rows[0].cls, "seated");
  assert.equal(rows[0].jobId, 9);
});

test("driftRows narrows to unseated classes", async () => {
  const { driftRows } = await import("../src/audit.ts");
  const mk = (cls) => ({ cls, pid: 1, ppid: 0, pgid: 1, argv0: "x", jobId: null, leaseOwner: null, leaseKey: null, detail: "" });
  assert.equal(driftRows([mk("queued"), mk("seated"), mk("parked")]).length, 0);
  assert.equal(driftRows([mk("unseated-t3"), mk("ad-hoc")]).length, 2);
});

// --- CLI verb ---

test("audit CLI: json mode emits rows plus a summary", () => {
  const r = rig();
  const out = cli(r, "audit", "--json");
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split("\n");
  const summary = JSON.parse(lines[lines.length - 1]);
  assert.equal(typeof summary.drift, "number");
  assert.equal(typeof summary.summary["ad-hoc"], "number");
  assert.ok(summary.mode === "queue-only" || summary.mode === "full");
});

test("audit CLI: unknown argument fails", () => {
  const r = rig();
  const out = cli(r, "audit", "--bogus");
  assert.equal(out.status, 1);
  // seam migration: @cutils/cli's wording is "unknown option"
  assert.match(out.stderr, /unknown option/);
});

// --- run --fail-fast ---

test("run --fail-fast exits 4 when the slot is saturated", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  process.env["COORDINATE_DB"] = r.env.COORDINATE_DB;
  const db = q.connect();
  // The lease owner must be a live pid, or the maintain pass reaps it and the
  // saturation disappears before the run ever sees it.
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  const grant = q.acquireLease(db, "machine:parity", holder, 2);
  assert.ok(grant !== null, "setup lease should grant against cap 2");
  // Cap is 2, lease cost is 2: nothing left for the seat.
  const out = cli(r, "run", "--key", "machine:parity", "--fail-fast", "--", "/bin/echo", "hi");
  assert.equal(out.status, 4, out.stdout + out.stderr);
  assert.match(out.stderr, /seat_unavailable/);
});

test("run without --fail-fast still queues for the slot", async () => {
  const r = rig();
  const q = await import("../src/queue.ts");
  process.env["COORDINATE_DB"] = r.env.COORDINATE_DB;
  const db = q.connect();
  // The lease owner must be a live pid, or the maintain pass reaps it.
  const holder = "pid:" + String(process.pid);
  q.registerEntity(db, holder, "process", null);
  const grant = q.acquireLease(db, "machine:parity", holder, 1);
  assert.ok(grant !== null);
  // Release the blocking lease in the background after a moment, so the
  // waiting run acquires and completes.
  setTimeout(() => {
    q.releaseLease(db, grant);
  }, 300);
  const out = cli(r, "run", "--key", "machine:parity", "--wait", "5s", "--", "/bin/echo", "ran");
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /ran/);
});
